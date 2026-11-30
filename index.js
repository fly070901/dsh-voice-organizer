/**
 * dsh-voice-input-pro —— 增强语音输入的 Host 半部。
 *
 * 浏览器半部（client.js）只负责录音与 WAV 编码，然后把规范音频 POST 过来；
 * 本半部完成整条增强链路：
 *
 *   1. 识别：调用宿主 `speechToText` 服务（内置 SenseVoice 本地引擎），
 *      使用 16 kHz 单声道 PCM16 WAV 规范音频，避免采样率/声道导致的识别劣化。
 *   2. 断句：由整理模型按语义补全标点、切分句子，一逗到底的口语会被重新断句。
 *   3. 整理：把碎片化口语重排为有结构、有逻辑的书面表达（纠错、去口头语、
 *      分段、必要时列出要点）；整理失败时回退为原始转写，功能不中断。
 *
 * 对外接口（都在 /api 之下，仅本机 owner 可访问）：
 *   GET  /voice-input/status     引擎与整理模型可用性
 *   POST /voice-input/transcribe {audio: base64(WAV)} → {raw, text, ...}
 */

/** Stable plugin name reported to the Host. */
export const name = 'dsh-voice-input-pro'

/** Services this Host half needs before `apply` runs. */
export const inject = ['connection']

/** Status route on the shared `/api` connection channel. */
const STATUS_PATH = '/api/voice-input/status'

/** Response contract version; bumped whenever the payload shape changes. */
const API_VERSION = 3

/** Transcription + organization route on the shared `/api` connection channel. */
const TRANSCRIBE_PATH = '/api/voice-input/transcribe'

/** Browser-half handshake, so the status route can report which Client build mounted. */
const PING_PATH = '/api/voice-input/ping'

/** Last mounted Client build reported by the browser half. */
let clientReport

/** Recognized audio ceiling; about 12 minutes of 16 kHz mono PCM16 speech. */
const MAX_AUDIO_BYTES = 24 * 1024 * 1024

const SPEECH_SAMPLE_RATE = 16000

/** Organization strengths accepted by the Host route. */
const MODES = ['clean', 'structured', 'raw']

const DEFAULT_MAX_TOKENS = 1200
const DEFAULT_ASR_TIMEOUT_MS = 180000
const DEFAULT_ORGANIZE_TIMEOUT_MS = 45000
/** Utterances shorter than this are returned as-is when the organizer fails. */
const MIN_ORGANIZE_CHARS = 2

/**
 * Organizer prompts keyed by output language. The transcript decides which one
 * runs, so an English dictation is never tidied with Chinese conventions.
 */
const ORGANIZER_PROMPTS = {
  zh: {
    system: [
      '你是中文语音输入的整理编辑。用户通过语音说出一段话，识别结果可能存在同音错字、重复、口头语、断句错误和碎片化表达。',
      '你的任务：把它整理成可以直接发送、阅读或执行的文字。',
      '',
      '必须遵守：',
      '1. 忠实：只改表达，不加事实。不补充原话没有的信息、数字、人名、承诺或结论；无法确定的专有名词写最可能的通用写法，不许编造细节。',
      '2. 纠错：修正语音识别造成的同音字、错别字、重复词、卡顿（“这个这个”“那个那个”），删除无意义的口头语（嗯、啊、呃、就是说、然后然后）；有语义的语气词保留。',
      '3. 断句：按语义补全标点（，。、？！：；），一句话表达一个意思，不要一逗到底；长句拆开，短句不要强行合并。',
      '4. 结构：把碎片化的口语按逻辑重组——总述在前、展开在后，或按时间、因果、并列关系排列；该分段就分段，列举用「- 」开头的短行，关键结论可用 **加粗**，但不要滥用排版。',
      '5. 语言：书面但自然，保留说话人的口吻和语气强度，不要写成公文或客服话术；不要添加“首先/其次/总而言之”这类没有信息量的连接语；英文术语、代码名、产品名照原样保留，不要翻译。',
      '6. 输出：只输出整理后的正文。不要解释、不要加“整理结果：”之类的前缀、不要用代码块包裹、不要复述原始口语。',
      '',
      '如果内容很短（例如一句话的指令、一个通知），直接输出整理后的这一句，不要强行分段或列点。',
    ].join('\n'),
    guide: {
      clean: '整理强度：轻度。保持原话的顺序和口语的自然度，只修正识别错字、补全标点、去掉重复和口头语，不做结构重组。',
      structured: '整理强度：结构化。在不改变原意的条件下按逻辑重组顺序：必要时分段，并列要点用「- 」开头的短行，关键结论可用 **加粗**。',
    },
    extra: '额外要求：',
    label: '语音识别原文（可能含错字、重复与口语碎片）：',
  },
  en: {
    system: [
      'You tidy English speech-to-text output. The user spoke a passage, and the transcript may contain misheard words, repeats, filler, missing punctuation and fragmented phrasing.',
      'Your job: turn it into text that can be sent, read or acted on exactly as written.',
      '',
      'Rules:',
      '1. Faithful: change wording only, never add facts. No new information, numbers, names, commitments or conclusions. When a proper noun is uncertain, write the most likely spelling instead of inventing detail.',
      '2. Fix recognition slips: correct misheard words the way the context implies, drop repeated words and false starts, delete filler (um, uh, er, like, you know, I mean, sort of, and repeated "and"); keep interjections that carry meaning.',
      '3. Punctuate: restore sentence boundaries and capitalisation, one idea per sentence; split run-ons, do not merge short sentences needlessly, and follow English punctuation conventions (period, comma, colon, semicolon, question mark).',
      '4. Structure: when the passage carries several points, order them by logic (summary first then details, or time / cause / parallel), split into paragraphs, use "- " bullets for enumerated items and **bold** for the key takeaway; never over-format.',
      '5. Language: keep the speaker\'s own words wherever possible; do not translate; preserve technical terms, code identifiers, product names and their casing exactly as spoken. Do not add empty connectives ("firstly", "in conclusion"). Keep the contractions the speaker used.',
      '6. Output: the tidied text only. No preamble, no "Here is the cleaned text:", no code fences, no restating of the original.',
      '',
      'When the input is very short (a one-line instruction or note), return that single tidied sentence without paragraphs or bullets.',
    ].join('\n'),
    guide: {
      clean: 'Strength: light. Keep the speaker\'s word order and natural tone; only fix recognition slips, restore punctuation and capitalisation, and drop filler and repeats. Do not restructure.',
      structured: 'Strength: structured. Reorder only where meaning is preserved: split into short paragraphs, use "- " bullets for parallel points, **bold** for the key conclusion. Keep it tight.',
    },
    extra: 'Extra requirement: ',
    label: 'Transcript from speech recognition (may contain misheard words, repeats and fragments):',
  },
}

/**
 * Pick the organizer language from the explicit configuration or the transcript.
 * A transcript counts as Chinese once it carries a handful of CJK characters and
 * at least a quarter of the letters, so mixed dictation leans Chinese.
 * @param raw - verbatim transcript.
 * @param configured - configured speech language, usually `auto`.
 * @returns `zh` or `en`.
 */
function promptLanguage(raw, configured) {
  if (configured === 'zh' || configured === 'en') return configured
  const cjk = (raw.match(/[\u3400-\u9fff]/g) ?? []).length
  const latin = (raw.match(/[A-Za-z]/g) ?? []).length
  if (cjk === 0) return latin === 0 ? 'zh' : 'en'
  if (latin === 0) return 'zh'
  return cjk >= 4 && cjk / (cjk + latin) >= 0.25 ? 'zh' : 'en'
}

/**
 * Read one optional positive integer from configuration.
 * @param value - raw configuration value.
 * @param fallback - value used when absent or unusable.
 * @returns the accepted number.
 */
function positive(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : fallback
}

/**
 * Read one optional non-empty string from configuration.
 * @param value - raw configuration value.
 * @returns the trimmed string, or undefined.
 */
function text(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/**
 * Normalize the bundle patch config into the values this Host half uses.
 * @param raw - plugin config object from the profile patch.
 * @returns detached settings with defaults applied.
 */
function normalizeConfig(raw) {
  const config = raw !== null && typeof raw === 'object' ? raw : {}
  return {
    provider: text(config.provider),
    model: text(config.model),
    reasoningEffort: text(config.reasoningEffort),
    speechProvider: text(config.speechProvider),
    language: text(config.language) ?? 'auto',
    mode: MODES.includes(config.mode) ? config.mode : 'structured',
    organize: config.organize !== false,
    instruction: text(config.instruction),
    maxTokens: positive(config.maxTokens, DEFAULT_MAX_TOKENS),
    asrTimeoutMs: positive(config.asrTimeoutMs, DEFAULT_ASR_TIMEOUT_MS),
    organizeTimeoutMs: positive(config.organizeTimeoutMs, DEFAULT_ORGANIZE_TIMEOUT_MS),
  }
}

/**
 * Answer one JSON request with no-store caching.
 * @param body - serializable payload.
 * @param status - HTTP status code.
 * @returns the Fetch response.
 */
function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * Build one failure payload the Client can localize.
 * @param code - stable machine-readable reason.
 * @param message - fallback human-readable reason.
 * @returns serializable failure body.
 */
function failure(code, message) {
  return { ok: false, code, message }
}

/**
 * Read four ASCII bytes from one Wave buffer.
 * @param view - data view over the Wave bytes.
 * @param offset - byte offset of the four-character code.
 * @returns the literal tag.
 */
function tag(view, offset) {
  return String.fromCharCode(view.getUint8(offset), view.getUint8(offset + 1), view.getUint8(offset + 2), view.getUint8(offset + 3))
}

/**
 * Rewrite PCM16 samples as the exact 44-byte header the speech service validates.
 * @param samples - little-endian PCM16 bytes.
 * @returns a canonical 16 kHz mono PCM16 Wave recording.
 */
function canonicalWave(samples) {
  const bytes = new Uint8Array(44 + samples.byteLength)
  const view = new DataView(bytes.buffer)
  const write = (offset, text) => { for (let i = 0; i < 4; i += 1) view.setUint8(offset + i, text.charCodeAt(i)) }
  write(0, 'RIFF')
  view.setUint32(4, bytes.byteLength - 8, true)
  write(8, 'WAVE')
  write(12, 'fmt ')
  view.setUint32(16, 16, true)
  view.setUint16(20, 1, true)
  view.setUint16(22, 1, true)
  view.setUint32(24, SPEECH_SAMPLE_RATE, true)
  view.setUint32(28, SPEECH_SAMPLE_RATE * 2, true)
  view.setUint16(32, 2, true)
  view.setUint16(34, 16, true)
  write(36, 'data')
  view.setUint32(40, samples.byteLength, true)
  bytes.set(samples, 44)
  return bytes
}

/**
 * Accept any chunk layout that carries canonical 16 kHz mono PCM16 samples, then
 * rewrite it into the exact header the speech service validates.
 * @param bytes - decoded Wave bytes.
 * @returns either canonical bytes with duration or a rejection reason.
 */
function inspectWave(bytes) {
  if (bytes.byteLength < 44) return { ok: false, message: '音频数据不完整，请重新录制。' }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  if (tag(view, 0) !== 'RIFF' || tag(view, 8) !== 'WAVE') {
    return { ok: false, message: '音频格式无法识别，请重新录制。' }
  }
  let format
  let channels
  let sampleRate
  let bits
  let offset = 12
  let dataOffset = -1
  let dataLength = 0
  while (offset + 8 <= bytes.byteLength) {
    const id = tag(view, offset)
    const size = view.getUint32(offset + 4, true)
    const body = offset + 8
    if (body + size > bytes.byteLength) break
    if (id === 'fmt ') {
      if (size < 16) return { ok: false, message: '音频格式无法识别，请重新录制。' }
      format = view.getUint16(body, true)
      channels = view.getUint16(body + 2, true)
      sampleRate = view.getUint32(body + 4, true)
      bits = view.getUint16(body + 14, true)
    } else if (id === 'data') {
      dataOffset = body
      dataLength = size
      break
    }
    offset = body + size + (size % 2)
  }
  if (dataOffset < 0 || format === undefined) return { ok: false, message: '音频数据不完整，请重新录制。' }
  if (format !== 1 || channels !== 1 || bits !== 16 || sampleRate !== SPEECH_SAMPLE_RATE) {
    return { ok: false, message: `音频必须是 ${SPEECH_SAMPLE_RATE} Hz 单声道 PCM16 WAV。` }
  }
  const available = Math.min(dataLength, bytes.byteLength - dataOffset)
  const even = available - (available % 2)
  if (even === 0) return { ok: false, message: '没有录到声音，请重新录制。' }
  return {
    ok: true,
    seconds: even / (SPEECH_SAMPLE_RATE * 2),
    bytes: canonicalWave(bytes.subarray(dataOffset, dataOffset + even)),
  }
}

/**
 * Describe registered recognizers and the organizer route without mutating anything.
 * @param ctx - Host context exposing optional speech and model services.
 * @param settings - normalized plugin settings.
 * @returns the Client-facing readiness snapshot.
 */
function readStatus(ctx, settings) {
  const speech = ctx.get('speechToText')
  const providers = []
  let selection
  if (speech !== undefined) {
    const snapshot = speech.snapshot()
    selection = { providerId: snapshot.selection.providerId, language: snapshot.selection.language }
    for (const provider of snapshot.providers) {
      providers.push({
        id: provider.id,
        name: provider.name,
        location: provider.location,
        languages: [...(provider.languages ?? [])],
        phase: provider.preparation?.phase ?? 'unprepared',
        message: typeof provider.preparation?.message === 'string' ? provider.preparation.message : undefined,
      })
    }
  }
  const route = organizerRoute(ctx, settings)
  return {
    ok: true,
    apiVersion: API_VERSION,
    speechAvailable: speech !== undefined,
    providers,
    selection,
    organizer: route === undefined ? { available: false } : { available: true, ...route },
    client: clientReport ?? null,
    modes: [...MODES],
    mode: settings.mode,
    organize: settings.organize,
    language: settings.language,
  }
}

/**
 * Resolve the model route used for organization: explicit config first, then the
 * deployment default model so a fresh install organizes without extra setup.
 * @param ctx - Host context.
 * @param settings - normalized plugin settings.
 * @returns a complete route, or undefined when no model can be resolved.
 */
function organizerRoute(ctx, settings) {
  if (settings.provider !== undefined && settings.model !== undefined) {
    return {
      provider: settings.provider,
      model: settings.model,
      ...settings.reasoningEffort === undefined ? {} : { reasoningEffort: settings.reasoningEffort },
    }
  }
  const fallback = ctx.get('agentDefaultModel')
  if (fallback === undefined || typeof fallback.currentSelection !== 'function') return undefined
  try {
    const selection = fallback.currentSelection()
    if (selection === null || typeof selection !== 'object') return undefined
    if (typeof selection.provider !== 'string' || typeof selection.model !== 'string') return undefined
    return {
      provider: selection.provider,
      model: selection.model,
      ...settings.reasoningEffort === undefined ? {} : { reasoningEffort: settings.reasoningEffort },
    }
  } catch {
    return undefined
  }
}

/**
 * Compose the organizer instruction for one transcript.
 * @param raw - verbatim speech recognition output.
 * @param mode - requested organization strength.
 * @param instruction - optional user instruction from configuration.
 * @param language - organizer language key, `zh` or `en`.
 * @returns one user-role message text.
 */
function organizerInput(raw, mode, instruction, language) {
  const prompt = ORGANIZER_PROMPTS[language] ?? ORGANIZER_PROMPTS.zh
  return [
    prompt.guide[mode] ?? prompt.guide.structured,
    instruction === undefined ? '' : `${prompt.extra}${instruction}`,
    '',
    prompt.label,
    '<<<',
    raw,
    '>>>',
  ].filter(line => line !== '').join('\n')
}

/**
 * Strip model wrappers that would otherwise land in the draft.
 * @param output - assembled model text.
 * @returns plain organized text.
 */
function cleanOutput(output) {
  let result = output.trim()
  if (result.startsWith('```')) {
    const lines = result.split('\n')
    if (lines.length > 1 && lines[lines.length - 1].trim() === '```') {
      result = lines.slice(1, -1).join('\n').trim()
    }
  }
  result = result.replace(/^(整理结果|整理后的文本|整理后|输出|结果)\s*[：:]\s*/, '')
  result = result.replace(/^(?:sure[,!.]+\s*)?(?:here (?:is|are)\s+)?(?:the\s+)?(?:cleaned|tidied|organi[sz]ed|formatted)\s+(?:text|version|transcript)\s*[：:]\s*/i, '')
  result = result.replace(/\n{3,}/g, '\n\n')
  return result.trim()
}

/**
 * Ask the model to correct, punctuate, and structure one transcript.
 * @param ctx - Host context.
 * @param settings - normalized plugin settings.
 * @param raw - verbatim transcript.
 * @param mode - requested organization strength.
 * @param parent - cancellation composed from the HTTP request and the call deadline.
 * @returns the organized text.
 * @throws when no model is available or the call fails.
 */
async function organize(ctx, settings, raw, mode, parent) {
  const llm = ctx.get('llm')
  if (llm === undefined) throw new Error('当前组合没有可用的 LLM 服务。')
  const route = organizerRoute(ctx, settings)
  if (route === undefined) throw new Error('没有可用的整理模型，请先配置默认模型。')
  const language = promptLanguage(raw, settings.language)
  const prompt = ORGANIZER_PROMPTS[language] ?? ORGANIZER_PROMPTS.zh
  const callDeadline = withDeadline(parent, settings.organizeTimeoutMs)
  try {
    const prepared = await llm.prepareCall({ ...route, maxTokens: settings.maxTokens }, callDeadline.signal)
    const options = {
      ...prepared.config,
      messages: [{ role: 'user', content: [{ type: 'text', text: organizerInput(raw, mode, settings.instruction, language) }] }],
      system: prompt.system,
      signal: callDeadline.signal,
    }
    let output = ''
    let terminal
    for await (const chunk of prepared.stream(options)) {
      if (chunk.type === 'text-delta') output += chunk.text
      else if (chunk.type === 'finish') terminal = chunk.reason
    }
    if (terminal?.kind === 'error' || terminal?.kind === 'aborted') {
      throw new Error(terminal.failure?.message ?? '整理模型调用失败。')
    }
    return cleanOutput(output)
  } finally {
    callDeadline.dispose()
  }
}

/**
 * Compose one request signal carrying the client disconnect and a hard deadline.
 * @param parent - signal from the HTTP request.
 * @param milliseconds - whole-call budget.
 * @returns composed signal plus the disposer that clears its timer.
 */
function withDeadline(parent, milliseconds) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('调用超时')), milliseconds)
  return {
    signal: AbortSignal.any([parent, controller.signal]),
    dispose() { clearTimeout(timer); controller.abort() },
  }
}

/**
 * Decode and validate one base64 Wave payload.
 * @param audio - base64 text from the Client.
 * @returns either canonical bytes with duration or a failure body.
 */
function readAudio(audio) {
  if (typeof audio !== 'string' || audio.length === 0) {
    return { failure: failure('bad-request', '请求缺少音频数据。') }
  }
  const bytes = new Uint8Array(Buffer.from(audio, 'base64'))
  if (bytes.byteLength > MAX_AUDIO_BYTES) {
    return { failure: failure('too-large', '录音过长，请缩短后重试。') }
  }
  const wave = inspectWave(bytes)
  if (!wave.ok) return { failure: failure('bad-audio', wave.message) }
  return { bytes: wave.bytes, seconds: wave.seconds }
}

/**
 * Execute transcription then organization for one upload.
 * @param ctx - Host context.
 * @param settings - normalized plugin settings.
 * @param request - buffered JSON request.
 * @returns the Fetch response carrying raw and organized text.
 */
async function transcribe(ctx, settings, request) {
  const contentType = request.headers.get('content-type') ?? ''
  if (!/^application\/json\b/.test(contentType)) {
    return json(failure('bad-request', '请求必须使用 application/json。'), 415)
  }
  let body
  try {
    body = await request.json()
  } catch {
    return json(failure('bad-request', '请求体不是合法 JSON。'), 400)
  }
  if (body === null || typeof body !== 'object') {
    return json(failure('bad-request', '请求体不是合法 JSON。'), 400)
  }
  const audio = readAudio(body.audio)
  if (audio.failure !== undefined) return json(audio.failure, 400)

  const speech = ctx.get('speechToText')
  if (speech === undefined) {
    return json(failure('no-engine', '当前组合没有启用语音识别服务。'), 503)
  }

  const mode = MODES.includes(body.mode) ? body.mode : settings.mode
  const language = text(body.language) ?? settings.language
  const startedAt = Date.now()

  let spec
  try {
    spec = speech.resolve({
      audio: audio.bytes,
      language,
      ...settings.speechProvider === undefined ? {} : { providerId: settings.speechProvider },
    })
  } catch (error) {
    return json(failure('no-provider', error instanceof Error ? error.message : '没有可用的语音识别引擎。'), 503)
  }

  const asrDeadline = withDeadline(request.signal, settings.asrTimeoutMs)
  let transcript
  try {
    transcript = await speech.transcribe(spec, asrDeadline.signal)
  } catch (error) {
    return json(failure('asr-failed', error instanceof Error ? error.message : '语音识别失败。'), 502)
  } finally {
    asrDeadline.dispose()
  }
  const asrMs = Date.now() - startedAt
  const raw = typeof transcript.text === 'string' ? transcript.text.trim() : ''
  const base = {
    ok: true,
    raw,
    audioSeconds: transcript.audioSeconds,
    inferenceSeconds: transcript.inferenceSeconds,
    mode,
    engine: spec.provider.info.id,
    timings: { asrMs },
  }
  if (raw.length === 0) return json({ ...base, text: '', organized: false, empty: true })
  if (raw.length < MIN_ORGANIZE_CHARS || mode === 'raw' || !settings.organize) {
    return json({ ...base, text: raw, organized: false })
  }

  const organizeStartedAt = Date.now()
  let organized
  try {
    organized = await organize(ctx, settings, raw, mode, request.signal)
  } catch (error) {
    const message = error instanceof Error ? error.message : '整理失败。'
    return json({
      ...base,
      text: raw,
      organized: false,
      warning: 'organize-failed',
      message,
      timings: { asrMs, organizeMs: Date.now() - organizeStartedAt },
    })
  }
  const route = organizerRoute(ctx, settings)
  return json({
    ...base,
    text: organized === undefined || organized.length === 0 ? raw : organized,
    organized: organized !== undefined && organized.length > 0,
    model: route === undefined ? null : { provider: route.provider, model: route.model },
    timings: { asrMs, organizeMs: Date.now() - organizeStartedAt },
  })
}

/**
 * Record the mounted browser half so a stale Client bundle is detectable from
 * the status route.
 * @param request - buffered JSON request from the Client half.
 * @returns the Fetch response acknowledging the handshake.
 */
async function ping(request) {
  let body
  try {
    body = await request.json()
  } catch {
    body = undefined
  }
  if (body !== null && typeof body === 'object') {
    clientReport = {
      at: Date.now(),
      stage: typeof body.stage === 'string' ? body.stage : undefined,
      clientVersion: typeof body.version === 'number' ? body.version : undefined,
      viewport: typeof body.viewport === 'string' ? body.viewport : undefined,
      message: typeof body.message === 'string' ? body.message : undefined,
    }
  }
  return json({ ok: true, apiVersion: API_VERSION })
}

/**
 * Mount both Host routes for the lifetime of this plugin entry.
 * @param ctx - Host context with the connection service.
 * @param config - plugin config from the bundle patch.
 */
export function apply(ctx, config) {
  const settings = normalizeConfig(config)
  const bridge = ctx.connection?.fetch
  if (!bridge || typeof bridge.register !== 'function') {
    throw new Error(
      '语音整理需要 DeepSeek Harness 0.2.x 及以上（缺少 connection.fetch 路由桥）。请先升级桌面端，再重新启用本插件。',
    )
  }
  ctx.effect(() => {
    const disposers = [
      ctx.connection.fetch.register({
        path: STATUS_PATH,
        methods: ['GET'],
        requestBody: 'buffered',
        fetch: async () => json(readStatus(ctx, settings)),
      }),
      ctx.connection.fetch.register({
        path: PING_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: request => ping(request),
      }),
      ctx.connection.fetch.register({
        path: TRANSCRIBE_PATH,
        methods: ['POST'],
        requestBody: 'buffered',
        fetch: request => transcribe(ctx, settings, request),
      }),
    ]
    return () => Promise.allSettled(disposers.map(dispose => dispose())).then(() => undefined)
  }, 'voice-input-pro: /api routes')
}
