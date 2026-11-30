/**
 * dsh-voice-input-pro —— 增强语音输入的浏览器半部。
 *
 * 结构：
 *   1. 录音与 WAV 编码（16 kHz 单声道 PCM16，交给 Host 的识别服务）；
 *   2. 调用 Host 路由 /api/voice-input/transcribe，拿回「识别原文 + 整理文本」；
 *   3. 接管模型选择器右侧的输入活动位（conversation.input.activity），
 *      录音时展开波形与计时；整理结果通过 inputActions.insertText 写入草稿，
 *      冲突时提供手动插入。
 *
 * 只使用 React（浏览器模块表基线）与 Host 主题 token，不依赖其他 Client 包。
 */
window.__ModuleLoader__.load({
  id: 'dsh-voice-input-pro',
  factory(require) {
    const React = require('react');
    const { useCallback, useEffect, useRef, useState } = React;
    const h = React.createElement;

    const NS = 'dsh-voice-input-pro';
    const SAMPLE_RATE = 16000;
    const MAX_SECONDS = 180;
    const CLIENT_VERSION = 5;
    const API_STATUS = '/api/voice-input/status';
    const API_TRANSCRIBE = '/api/voice-input/transcribe';
    const API_PING = '/api/voice-input/ping';
    const MODE_ORDER = ['structured', 'clean', 'raw'];
    const MODE_KEY = 'dsh-voice-input-pro:mode';

    /* ------------------------------------------------------------------ */
    /* 文案                                                                */
    /* ------------------------------------------------------------------ */

    const zh = {
      trigger: '语音整理',
      stop: '停止',
      starting: '准备麦克风…',
      working: '转写整理中…',
      cancel: '取消',
      done: '已插入草稿',
      insert: '插入草稿',
      insertHint: '草稿已变化，点击插入整理结果',
      retry: '重试',
      retryHint: '重新提交上一段录音',
      modeHint: '整理强度：结构化＝分段列点，精简＝只纠错断句，原样＝不改写',
      'mode.structured': '结构化',
      'mode.clean': '精简',
      'mode.raw': '原样',
      empty: '没有识别到语音内容',
      organizeFailed: '整理未成功，已插入识别原文',
      cancelled: '已取消',
      'err.permission': '麦克风权限未开启，请在浏览器和系统设置中允许访问。',
      'err.unavailable': '当前浏览器无法录音，请改用支持麦克风的浏览器。',
      'err.deviceMissing': '没有找到可用的麦克风设备。',
      'err.empty': '录音太短或没有声音，请重新录制。',
      'err.decode': '录音解码失败，请重新录制。',
      'err.network': '无法连接宿主管道，请确认本机 Harness 仍在运行。',
      'err.routeMissing': '宿主没有加载语音整理插件，请检查插件是否已启用。',
      'err.noEngine': '当前组合没有启用语音识别引擎。',
      'err.noProvider': '没有可用的语音识别引擎。',
      'err.asrFailed': '语音识别失败。',
      'err.badAudio': '音频格式不被接受。',
      'err.tooLarge': '录音过长，请缩短后重试。',
      'err.busy': '正在处理上一段录音。',
    };

    const en = {
      trigger: 'Voice tidy',
      stop: 'Stop',
      starting: 'Opening microphone…',
      working: 'Transcribing…',
      cancel: 'Cancel',
      done: 'Inserted into draft',
      insert: 'Insert draft',
      insertHint: 'The draft changed; insert the result manually',
      retry: 'Retry',
      retryHint: 'Resubmit the previous recording',
      modeHint: 'Tidy strength: structured (sections and bullets), clean (fix and punctuate), raw (verbatim)',
      'mode.structured': 'Structured',
      'mode.clean': 'Clean',
      'mode.raw': 'Verbatim',
      empty: 'No speech detected',
      organizeFailed: 'Tidy failed; inserted the raw transcript instead',
      cancelled: 'Cancelled',
      'err.permission': 'Microphone permission is off. Allow it in the browser and the system settings.',
      'err.unavailable': 'This browser cannot record. Try a microphone-capable browser.',
      'err.deviceMissing': 'No microphone is available.',
      'err.empty': 'The recording was too short or silent. Try again.',
      'err.decode': 'The recording could not be decoded. Try again.',
      'err.network': 'Cannot reach the host. Check that the local Harness is still running.',
      'err.routeMissing': 'The host did not load the voice plugin. Check that it is enabled.',
      'err.noEngine': 'The composition has no speech recognition engine enabled.',
      'err.noProvider': 'No speech recognition engine is available.',
      'err.asrFailed': 'Speech recognition failed.',
      'err.badAudio': 'The audio format was rejected.',
      'err.tooLarge': 'The recording is too long. Shorten it and retry.',
      'err.busy': 'The previous recording is still processing.',
    };

    const FALLBACK = zh;

    /* ------------------------------------------------------------------ */
    /* 音频：WAV 编码、录音、重采样                                          */
    /* ------------------------------------------------------------------ */

    function RecorderError(kind) {
      this.name = 'RecorderError';
      this.kind = kind;
      this.message = kind;
    }
    RecorderError.prototype = Object.create(Error.prototype);

    function writeTag(view, offset, value) {
      for (let i = 0; i < 4; i += 1) view.setUint8(offset + i, value.charCodeAt(i));
    }

    /** Encode mono float samples as a canonical 44-byte RIFF/WAVE PCM16 buffer. */
    function encodeWave(samples) {
      const buffer = new ArrayBuffer(44 + samples.length * 2);
      const view = new DataView(buffer);
      writeTag(view, 0, 'RIFF');
      view.setUint32(4, 36 + samples.length * 2, true);
      writeTag(view, 8, 'WAVE');
      writeTag(view, 12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, SAMPLE_RATE, true);
      view.setUint32(28, SAMPLE_RATE * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      writeTag(view, 36, 'data');
      view.setUint32(40, samples.length * 2, true);
      for (let i = 0; i < samples.length; i += 1) {
        const value = Math.max(-1, Math.min(1, samples[i]));
        view.setInt16(44 + i * 2, value < 0 ? value * 0x8000 : value * 0x7fff, true);
      }
      return new Uint8Array(buffer);
    }

    /** Encode bytes as base64 without a call-stack overflow on long recordings. */
    function toBase64(bytes) {
      let binary = '';
      for (let offset = 0; offset < bytes.length; offset += 8192) {
        binary += String.fromCharCode.apply(null, bytes.subarray(offset, offset + 8192));
      }
      return btoa(binary);
    }

    /** Decode any browser recording into canonical 16 kHz mono WAV samples. */
    async function decodeToWave(blob, maxSeconds) {
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
      if (!AudioCtx || !Offline) throw new RecorderError('decode');
      const context = new AudioCtx();
      let decoded;
      try {
        decoded = await context.decodeAudioData(await blob.arrayBuffer());
      } finally {
        if (typeof context.close === 'function') void context.close();
      }
      const length = Math.max(1, Math.round(Math.min(decoded.duration, maxSeconds) * SAMPLE_RATE));
      const offline = new Offline(1, length, SAMPLE_RATE);
      const source = offline.createBufferSource();
      source.buffer = decoded;
      source.connect(offline.destination);
      source.start();
      const rendered = await offline.startRendering();
      return encodeWave(rendered.getChannelData(0));
    }

    /** One microphone recording session with a live amplitude probe. */
    function Recorder() {
      this.stream = null;
      this.recorder = null;
      this.chunks = [];
      this.analyser = null;
      this.samples = null;
      this.audioContext = null;
      this.startedAt = 0;
    }

    Recorder.prototype.start = async function start() {
      const media = navigator.mediaDevices;
      if (!media || typeof media.getUserMedia !== 'function' || typeof window.MediaRecorder !== 'function') {
        throw new RecorderError('unavailable');
      }
      const constraints = {
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      };
      try {
        this.stream = await media.getUserMedia(constraints);
      } catch (error) {
        const name = error && typeof error.name === 'string' ? error.name : '';
        if (name === 'NotAllowedError' || name === 'SecurityError') throw new RecorderError('permission');
        if (name === 'NotFoundError' || name === 'OverconstrainedError') throw new RecorderError('deviceMissing');
        throw new RecorderError('unavailable');
      }
      this.chunks = [];
      this.recorder = new window.MediaRecorder(this.stream);
      this.recorder.addEventListener('dataavailable', event => {
        if (event.data && event.data.size > 0) this.chunks.push(event.data);
      });
      this.recorder.start();
      this.startedAt = performance.now();
      const AudioCtx = window.AudioContext || window.webkitAudioContext;
      if (AudioCtx) {
        try {
          this.audioContext = new AudioCtx();
          const source = this.audioContext.createMediaStreamSource(this.stream);
          this.analyser = this.audioContext.createAnalyser();
          this.analyser.fftSize = 512;
          this.samples = new Uint8Array(this.analyser.fftSize);
          source.connect(this.analyser);
        } catch {
          this.analyser = null;
        }
      }
    };

    /** Current peak amplitude in the 0..1 range, or 0 without a probe. */
    Recorder.prototype.amplitude = function amplitude() {
      if (!this.analyser || !this.samples) return 0;
      this.analyser.getByteTimeDomainData(this.samples);
      let peak = 0;
      for (let i = 0; i < this.samples.length; i += 1) {
        const delta = Math.abs(this.samples[i] - 128) / 128;
        if (delta > peak) peak = delta;
      }
      return peak;
    };

    Recorder.prototype.elapsed = function elapsed() {
      return this.startedAt === 0 ? 0 : (performance.now() - this.startedAt) / 1000;
    };

    /** Finish the recording and return canonical WAV bytes. */
    Recorder.prototype.stop = async function stop() {
      const recorder = this.recorder;
      if (!recorder) throw new RecorderError('empty');
      const seconds = this.elapsed();
      const blob = await new Promise((resolve, reject) => {
        recorder.addEventListener('stop', () => {
          resolve(new Blob(this.chunks, { type: recorder.mimeType || 'audio/webm' }));
        }, { once: true });
        try {
          recorder.stop();
        } catch (error) {
          reject(error);
        }
      });
      this.dispose();
      if (blob.size === 0 || seconds < 0.25) throw new RecorderError('empty');
      return await decodeToWave(blob, Math.min(seconds + 0.3, MAX_SECONDS));
    };

    /** Release the microphone and close the probe context. */
    Recorder.prototype.dispose = function dispose() {
      if (this.recorder) {
        try {
          if (this.recorder.state !== 'inactive') this.recorder.stop();
        } catch {
          /* already stopped */
        }
        this.recorder = null;
      }
      if (this.stream) {
        for (const track of this.stream.getTracks()) track.stop();
        this.stream = null;
      }
      if (this.audioContext) {
        try {
          void this.audioContext.close();
        } catch {
          /* already closed */
        }
        this.audioContext = null;
      }
      this.analyser = null;
      this.samples = null;
      this.startedAt = 0;
    };

    /* ------------------------------------------------------------------ */
    /* Host 路由                                                            */
    /* ------------------------------------------------------------------ */

    let rememberedPrefix;

    /** Candidate mount prefixes prepended to the absolute `/api/...` route. */
    function mountPrefixes() {
      const prefixes = [];
      if (typeof rememberedPrefix === 'string') prefixes.push(rememberedPrefix);
      try {
        const mount = new URL('.', window.location.href).pathname.replace(/\/+$/, '');
        if (mount !== '' && !prefixes.includes(mount)) prefixes.push(mount);
      } catch {
        /* about:blank or opaque origin */
      }
      if (!prefixes.includes('')) prefixes.push('');
      return prefixes;
    }

    /** Call one Host route, trying each candidate mount prefix once. */
    async function callHost(path, body, signal) {
      let lastFailure;
      for (const prefix of mountPrefixes()) {
        const url = `${prefix}${path}`;
        let response;
        try {
          response = await window.fetch(url, {
            method: body === undefined ? 'GET' : 'POST',
            credentials: 'same-origin',
            cache: 'no-store',
            signal,
            ...body === undefined ? {} : {
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify(body),
            },
          });
        } catch (error) {
          if (signal && signal.aborted) throw error;
          lastFailure = { ok: false, code: 'network', message: String((error && error.message) || error) };
          continue;
        }
        if (response.status === 404) {
          lastFailure = { ok: false, code: 'route-missing', message: url };
          continue;
        }
        rememberedPrefix = prefix;
        const payload = await response.json().catch(() => null);
        if (payload === null) {
          lastFailure = { ok: false, code: 'network', message: `HTTP ${response.status}` };
          continue;
        }
        return payload;
      }
      return lastFailure || { ok: false, code: 'network', message: 'host unreachable' };
    }

    /* ------------------------------------------------------------------ */
    /* 组件                                                                */
    /* ------------------------------------------------------------------ */

    function formatClock(seconds) {
      const total = Math.max(0, Math.floor(seconds));
      const minutes = Math.floor(total / 60);
      return `${minutes}:${String(total % 60).padStart(2, '0')}`;
    }

    function readMode() {
      try {
        const saved = window.localStorage.getItem(MODE_KEY);
        if (MODE_ORDER.includes(saved)) return saved;
      } catch {
        /* storage disabled */
      }
      return 'structured';
    }

    function MicIcon(props) {
      return h('svg', {
        viewBox: '0 0 24 24',
        width: 13,
        height: 13,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': true,
        focusable: false,
        style: { display: 'block' },
      }, h('rect', { x: 9, y: 2.5, width: 6, height: 11, rx: 3 }),
      h('path', { d: 'M5.5 11a6.5 6.5 0 0 0 13 0' }),
      h('path', { d: 'M12 17.5V21' }),
      h('path', { d: props.state === 'recording' ? 'M8.5 3.5h7' : 'M9 21h6' }));
    }

    function VoiceInputPro(props) {
      const inputActions = props.inputActions;
      const translate = useCallback(key => {
        if (typeof props.t === 'function') {
          const value = props.t(key);
          if (typeof value === 'string' && value !== key) return value;
        }
        return FALLBACK[key] ?? key;
      }, [props.t]);

      const [phase, setPhase] = useState('idle');
      const [elapsed, setElapsed] = useState(0);
      const [mode, setMode] = useState(readMode);
      const [notice, setNotice] = useState(null);
      const [readiness, setReadiness] = useState(null);

      const recorderRef = useRef(null);
      const spanRef = useRef(undefined);
      const audioRef = useRef(null);
      const pendingRef = useRef(null);
      const abortRef = useRef(null);
      const canvasRef = useRef(null);
      const aliveRef = useRef(true);

      useEffect(() => {
        aliveRef.current = true;
        return () => {
          aliveRef.current = false;
          if (recorderRef.current) recorderRef.current.dispose();
          if (abortRef.current) abortRef.current.abort();
          if (noticeTimer.current) clearTimeout(noticeTimer.current);
        };
      }, []);

      const noticeTimer = useRef(0);

      const flash = useCallback((text, kind, retryable) => {
        if (!aliveRef.current) return;
        setNotice({ text, kind, retryable: retryable === true });
        if (noticeTimer.current) clearTimeout(noticeTimer.current);
        noticeTimer.current = setTimeout(() => {
          if (aliveRef.current) setNotice(null);
        }, retryable === true ? 12000 : 5000);
      }, []);

      /** Host codes arrive kebab-cased (`asr-failed`); locale keys spell them camel-cased. */
      const errorKey = code => {
        if (typeof code !== 'string' || code === '') return '';
        const camel = code.replace(/-([a-z])/g, (_, c) => c.toUpperCase());
        for (const key of [`err.${code}`, `err.${camel}`]) {
          if (FALLBACK[key] !== undefined) return key;
        }
        return '';
      };

      const fail = useCallback((kind, retryable) => {
        const key = errorKey(kind);
        flash(translate(key === '' ? 'err.unavailable' : key), 'error', retryable);
      }, [flash, translate]);

      /** Map a Host failure payload onto a localized message. */
      const reportFailure = useCallback(payload => {
        const code = payload && payload.code;
        const known = errorKey(code);
        if (known !== '') {
          flash(translate(known), 'error', code === 'network' || code === 'asr-failed');
          return;
        }
        flash((payload && payload.message) || translate('err.network'), 'error', true);
      }, [flash, translate]);

      useEffect(() => {
        let disposed = false;
        void callHost(API_PING, {
          version: CLIENT_VERSION,
          stage: 'mount',
          viewport: `${window.innerWidth}x${window.innerHeight}`,
        }).catch(() => {});
        callHost(API_STATUS).then(payload => {
          if (!disposed && payload && payload.ok) setReadiness(payload);
        }).catch(() => {});
        return () => {
          disposed = true;
        };
      }, []);

      /* 计时与上限自动结束 */
      useEffect(() => {
        if (phase !== 'recording') return undefined;
        const timer = setInterval(() => {
          const recorder = recorderRef.current;
          if (!recorder) return;
          const seconds = recorder.elapsed();
          setElapsed(seconds);
          if (seconds >= MAX_SECONDS) {
            void finishRef.current();
          }
        }, 200);
        return () => clearInterval(timer);
      }, [phase]);

      /* 录音波形 */
      useEffect(() => {
        if (phase !== 'recording') return undefined;
        const canvas = canvasRef.current;
        if (!canvas) return undefined;
        const context = canvas.getContext('2d');
        if (!context) return undefined;
        const bars = new Array(28).fill(0);
        let frame = 0;
        const draw = () => {
          const recorder = recorderRef.current;
          bars.push(recorder ? recorder.amplitude() : 0);
          bars.shift();
          const rect = canvas.getBoundingClientRect();
          const width = Math.max(48, Math.round(rect.width));
          const height = Math.max(14, Math.round(rect.height));
          const ratio = window.devicePixelRatio || 1;
          if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
            canvas.width = Math.round(width * ratio);
            canvas.height = Math.round(height * ratio);
          }
          context.setTransform(ratio, 0, 0, ratio, 0, 0);
          context.clearRect(0, 0, width, height);
          const style = window.getComputedStyle(canvas);
          context.strokeStyle = style.color || 'currentColor';
          context.lineWidth = 1.6;
          context.lineCap = 'round';
          const step = width / bars.length;
          for (let i = 0; i < bars.length; i += 1) {
            const amplitude = Math.min(1, bars[i] * 3.2);
            const barHeight = Math.max(1.6, amplitude * (height - 3));
            const x = i * step + step / 2;
            const middle = height / 2;
            context.beginPath();
            context.moveTo(x, middle - barHeight / 2);
            context.lineTo(x, middle + barHeight / 2);
            context.stroke();
          }
          frame = window.requestAnimationFrame(draw);
        };
        frame = window.requestAnimationFrame(draw);
        return () => window.cancelAnimationFrame(frame);
      }, [phase]);

      const resetToIdle = useCallback(() => {
        if (!aliveRef.current) return;
        setPhase('idle');
        setElapsed(0);
      }, []);

      const startRecording = useCallback(async () => {
        if (phase !== 'idle' && phase !== 'error') return;
        setNotice(null);
        pendingRef.current = null;
        setPhase('starting');
        spanRef.current = typeof inputActions.captureInsertion === 'function'
          ? inputActions.captureInsertion()
          : undefined;
        const recorder = new Recorder();
        recorderRef.current = recorder;
        try {
          await recorder.start();
          if (!aliveRef.current) {
            recorder.dispose();
            return;
          }
          setElapsed(0);
          setPhase('recording');
        } catch (error) {
          recorder.dispose();
          recorderRef.current = null;
          resetToIdle();
          fail(error && error.kind ? error.kind : 'unavailable', false);
        }
      }, [fail, inputActions, phase, resetToIdle]);

      const insertText = useCallback((text, span) => {
        if (!inputActions || typeof inputActions.insertText !== 'function') return false;
        try {
          return inputActions.insertText(text, span) !== false;
        } catch {
          return false;
        }
      }, [inputActions]);

      const submit = useCallback(async audio => {
        setPhase('working');
        const controller = new AbortController();
        abortRef.current = controller;
        let payload;
        try {
          payload = await callHost(API_TRANSCRIBE, { audio, mode }, controller.signal);
        } catch (error) {
          if (controller.signal.aborted) {
            resetToIdle();
            flash(translate('cancelled'), 'info', false);
            return;
          }
          reportFailure({ code: 'network', message: String((error && error.message) || error) });
          setPhase('error');
          return;
        } finally {
          abortRef.current = null;
        }
        if (!aliveRef.current) return;
        if (!payload || payload.ok !== true) {
          reportFailure(payload);
          setPhase('error');
          return;
        }
        if (payload.empty === true || !payload.text) {
          resetToIdle();
          flash(translate('empty'), 'info', false);
          return;
        }
        if (payload.organized === false && payload.warning === 'organize-failed') {
          flash(translate('organizeFailed'), 'warn', false);
        }
        const inserted = insertText(payload.text, spanRef.current);
        if (inserted) {
          pendingRef.current = null;
          resetToIdle();
          audioRef.current = null;
          flash(translate('done'), 'success', false);
          return;
        }
        pendingRef.current = payload.text;
        setPhase('insert-pending');
        audioRef.current = null;
        flash(translate('insertHint'), 'warn', false);
      }, [flash, insertText, mode, reportFailure, resetToIdle, translate]);

      const finishRecording = useCallback(async () => {
        const recorder = recorderRef.current;
        if (!recorder) return;
        setPhase('working');
        let wav;
        try {
          wav = await recorder.stop();
        } catch (error) {
          recorderRef.current = null;
          resetToIdle();
          fail(error && error.kind ? error.kind : 'empty', false);
          return;
        }
        recorderRef.current = null;
        const audio = toBase64(wav);
        audioRef.current = audio;
        await submit(audio);
      }, [fail, resetToIdle, submit]);
      const finishRef = useRef(finishRecording);
      finishRef.current = finishRecording;

      const cancelRecording = useCallback(() => {
        const recorder = recorderRef.current;
        recorderRef.current = null;
        if (recorder) recorder.dispose();
        resetToIdle();
        flash(translate('cancelled'), 'info', false);
      }, [flash, resetToIdle, translate]);

      const abortWork = useCallback(() => {
        if (abortRef.current) {
          abortRef.current.abort();
          abortRef.current = null;
        }
        resetToIdle();
        flash(translate('cancelled'), 'info', false);
      }, [flash, resetToIdle, translate]);

      const retrySubmit = useCallback(() => {
        if (typeof audioRef.current === 'string' && audioRef.current.length > 0) {
          void submit(audioRef.current);
        }
      }, [submit]);

      const retryInsert = useCallback(() => {
        const pending = pendingRef.current;
        if (typeof pending !== 'string' || pending.length === 0) return;
        const span = typeof inputActions.captureInsertion === 'function'
          ? inputActions.captureInsertion()
          : undefined;
        if (!insertText(pending, span)) {
          flash(translate('insertHint'), 'warn', false);
          return;
        }
        pendingRef.current = null;
        resetToIdle();
        flash(translate('done'), 'success', false);
      }, [flash, inputActions, insertText, resetToIdle, translate]);

      useEffect(() => {
        if (phase !== 'recording' && phase !== 'starting' && phase !== 'working') return undefined;
        const onKey = event => {
          if (event.key !== 'Escape') return;
          event.preventDefault();
          if (phase === 'recording' || phase === 'starting') cancelRecording();
          else abortWork();
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
      }, [abortWork, cancelRecording, phase]);

      const onToggle = useCallback(() => {
        if (phase === 'recording') {
          void finishRecording();
          return;
        }
        if (phase === 'starting') return;
        if (phase === 'working') {
          abortWork();
          return;
        }
        if (phase === 'insert-pending') {
          retryInsert();
          return;
        }
        void startRecording();
      }, [abortWork, finishRecording, phase, retryInsert, startRecording]);

      const onCycleMode = useCallback(() => {
        const next = MODE_ORDER[(MODE_ORDER.indexOf(mode) + 1) % MODE_ORDER.length];
        setMode(next);
        try {
          window.localStorage.setItem(MODE_KEY, next);
        } catch {
          /* storage disabled */
        }
      }, [mode]);

      const busy = phase === 'working';
      const recording = phase === 'recording';
      const starting = phase === 'starting';
      const expanded = recording || starting || busy || phase === 'insert-pending' || notice !== null;

      /* 展开时占住工具栏宽度，挂载/卸载都要归还 */
      useEffect(() => {
        const notify = props.onActiveChange;
        if (typeof notify !== 'function') return undefined;
        notify(expanded);
        return () => notify(false);
      }, [expanded, props.onActiveChange]);

      let label = translate('trigger');
      if (recording) label = `${translate('stop')} · ${formatClock(elapsed)}`;
      else if (starting) label = translate('starting');
      else if (busy) label = translate('working');
      else if (phase === 'insert-pending') label = translate('insert');

      const status = notice ? notice.text : '';
      const tone = notice ? notice.kind : 'info';
      const locked = props.locked === true;

      return h('div', {
        className: [
          'vip',
          expanded ? 'vip--active' : '',
          recording ? 'vip--recording' : '',
          tone === 'error' ? 'vip--error' : '',
        ].filter(Boolean).join(' '),
      },
      h('button', {
        type: 'button',
        className: ['vip-trigger', recording ? 'vip-trigger--recording' : '', busy ? 'vip-trigger--busy' : '']
          .filter(Boolean).join(' '),
        onClick: onToggle,
        disabled: starting || locked,
        'aria-label': label,
        'aria-pressed': recording,
        title: recording
          ? translate('stop')
          : busy ? translate('cancel') : translate('trigger'),
      },
      starting || busy
        ? h('span', { className: 'vip-spinner', 'aria-hidden': true })
        : recording
          ? h('span', { className: 'vip-stop', 'aria-hidden': true })
          : h(MicIcon, { state: 'idle' })),

      expanded && (recording || starting || busy)
        ? h('span', { className: 'vip-label' }, recording ? formatClock(elapsed) : label)
        : null,

      recording ? h('canvas', {
        ref: canvasRef,
        className: 'vip-wave',
        width: 96,
        height: 16,
        'aria-hidden': true,
      }) : null,

      phase === 'insert-pending'
        ? h('button', {
          type: 'button',
          className: 'vip-insert',
          onClick: retryInsert,
          title: translate('insertHint'),
        }, translate('insert'))
        : null,

      notice && notice.retryable
        ? h('button', {
          type: 'button',
          className: 'vip-insert',
          onClick: retrySubmit,
          title: translate('retryHint'),
        }, translate('retry'))
        : null,

      phase === 'idle' || phase === 'error'
        ? h('button', {
          type: 'button',
          className: 'vip-mode',
          onClick: onCycleMode,
          title: `${translate('modeHint')}·${translate(`mode.${mode}`)}`,
          'aria-label': `${translate('modeHint')}·${translate(`mode.${mode}`)}`,
        }, translate(`mode.${mode}`))
        : null,

      status ? h('span', {
        className: 'vip-status',
        role: 'status',
        'aria-live': 'polite',
      }, status) : null,

      readiness && readiness.speechAvailable === false
        ? h('span', { className: 'vip-status vip-status--warn' }, translate('err.noEngine'))
        : null);
    }

    /* 渲染兜底：组件抛错时不要连带整格输入活动位一起变空 */
    class Boundary extends React.Component {
      constructor(props) {
        super(props);
        this.state = { failed: false };
      }

      static getDerivedStateFromError() {
        return { failed: true };
      }

      componentDidCatch(error) {
        void callHost(API_PING, {
          version: CLIENT_VERSION,
          stage: 'crash',
          message: String((error && error.message) || error),
        }).catch(() => {});
      }

      render() {
        /* 崩溃时保留一个可见占位，避免整格静默变空、也便于用户反馈 */
        return this.state.failed
          ? h('span', { className: 'vip vip--error', role: 'status' }, 'Voice tidy: failed')
          : this.props.children;
      }
    }

    function VoiceInputProSafe(props) {
      return h(Boundary, null, h(VoiceInputPro, props));
    }

    /* ------------------------------------------------------------------ */
    /* 样式（仅主题 token）                                                  */
    /* ------------------------------------------------------------------ */

    const STYLE = `
.vip{display:inline-flex;align-items:center;gap:6px;min-height:26px;font-size:12px;line-height:1;color:var(--dsw-alias-label-secondary);min-width:0}
.vip-trigger{display:inline-flex;align-items:center;justify-content:center;width:26px;height:26px;padding:0;border:1px solid transparent;border-radius:999px;background:transparent;color:inherit;font:inherit;cursor:pointer;transition:background .15s ease,border-color .15s ease,color .15s ease;flex:none}
.vip-trigger:hover:not(:disabled){background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary)}
.vip-trigger:focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.vip-trigger:disabled{opacity:.55;cursor:default}
.vip-trigger--recording{border-color:var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 12%,transparent)}
.vip-trigger--busy{cursor:progress;color:var(--dsw-alias-brand-primary)}
.vip-stop{display:block;width:8px;height:8px;border-radius:2px;background:currentColor}
.vip-label{white-space:nowrap;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-secondary)}
.vip-wave{width:96px;height:16px;color:var(--dsw-alias-state-error-primary);flex:none}
.vip-spinner{width:12px;height:12px;border-radius:50%;border:1.6px solid currentColor;border-top-color:transparent;animation:vip-spin .9s linear infinite;flex:none}
@keyframes vip-spin{to{transform:rotate(360deg)}}
.vip-mode,.vip-insert{height:22px;padding:0 7px;border:1px solid var(--dsw-alias-border-l1);border-radius:999px;background:transparent;color:var(--dsw-alias-label-secondary);font:inherit;font-size:11px;cursor:pointer;flex:none}
.vip-mode:hover,.vip-insert:hover{background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-color:var(--dsw-alias-border-l2)}
.vip-insert{border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-brand-primary);font-size:12px}
.vip-status{color:var(--dsw-alias-label-secondary);max-width:20em;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.vip--error .vip-status{color:var(--dsw-alias-state-error-primary)}
.vip-status--warn{color:var(--dsw-alias-state-warn-primary)}
@media (prefers-reduced-motion:reduce){.vip-spinner{animation:none}.vip-trigger{transition:none}}
`;

    /* ------------------------------------------------------------------ */
    /* 插件入口                                                            */
    /* ------------------------------------------------------------------ */

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        try {
          ctx.locale.register(NS, { zh, en });
        } catch (error) {
          /* 语言包注册失败时组件会退回内置中文文案，不影响入口渲染 */
          console.warn('[dsh-voice-input-pro] locale register failed', error);
        }
        ctx.effect(() => {
          const style = document.createElement('style');
          style.dataset.dshPlugin = NS;
          style.textContent = STYLE;
          document.head.append(style);
          return () => style.remove();
        }, 'voice-input-pro: styles');
        /* 握手：让 Host 的 status 路由能看出是哪一版浏览器半边挂上了 */
        const viewport = `${window.innerWidth}x${window.innerHeight}`;
        void callHost(API_PING, { version: CLIENT_VERSION, stage: 'apply', viewport }).catch(() => {});
        const report = (stage, error) => {
          void callHost(API_PING, {
            version: CLIENT_VERSION,
            stage,
            message: String((error && error.message) || error),
          }).catch(() => {});
        };
        /* 注册顺序：优先接管麦克风格位，失败逐级降级，任何一步抛错都不至于让入口整体消失 */
        const registerDock = () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'voice-input-pro',
          order: 3,
          locale: NS,
        }, VoiceInputProSafe);
        const registerActivity = () => {
          try {
            return ctx.slots.register({ name: 'conversation.input.activity', locale: NS, priority: -1 }, VoiceInputProSafe);
          } catch (first) {
            report('fallback:activity-priority', first);
            try {
              return ctx.slots.register({ name: 'conversation.input.activity', locale: NS }, VoiceInputProSafe);
            } catch (second) {
              report('fallback:activity-default', second);
              return registerDock();
            }
          }
        };
        try {
          ctx.slots.inject('conversation.input.activity', registerActivity);
        } catch (error) {
          report('fallback:no-activity-slot', error);
          registerDock();
        }
      },
    };
  },
});
