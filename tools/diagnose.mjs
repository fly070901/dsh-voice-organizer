#!/usr/bin/env node
/**
 * 语音整理 · 入口自检
 *
 * 用法：node tools/diagnose.mjs [端口]
 *   端口省略时读环境变量 DSH_PORT，再不行默认 50183。
 *
 * 做四件事，任何一件失败都会指出是哪一层断了：
 *   1. 宿主路由 /api/voice-input/status 是否可达（插件是否装好、ASR/整理模型是否就绪）
 *   2. 页面里是否加载了当前版本的客户端半边（握手 clientVersion）
 *   3. 浏览器控制台是否抛出 slot 注册冲突等异常
 *   4. DOM 里是否真的渲染出 .vip-trigger 按钮
 *
 * 依赖：本机已安装的 Chromium / Edge / Chrome 任一；无需 npm 包。
 */
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, mkdtempSync, rmSync } from 'node:fs'
import { createHash, createHmac } from 'node:crypto'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const port = process.argv[2] ?? process.env.DSH_PORT ?? '50183'
const origin = `http://127.0.0.1:${port}`
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const results = []
const check = (name, ok, detail) => {
  results.push({ name, ok, detail })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`)
}

/* 当前客户端版本：从 client.js 里读，避免和代码漂移 */
const clientVersion = (() => {
  try {
    const source = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
    const hit = /const CLIENT_VERSION = (\d+)/.exec(source)
    return hit ? Number(hit[1]) : null
  } catch {
    return null
  }
})()

/* 1) 宿主路由 ---------------------------------------------------------- */
const credentialsPath = join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.dsh', '.credentials.yaml')
let cookie = null
try {
  const text = readFileSync(credentialsPath, 'utf8')
  const block = /client-connection\/browser-session:[\s\S]*?secret:\s*(\S+)/.exec(text)
  if (block) {
    const secret = Buffer.from(block[1], 'base64url')
    const authority = `127.0.0.1:${port}`
    const now = Date.now()
    const b64 = value => Buffer.from(value).toString('base64url')
    const body = b64(Buffer.from(JSON.stringify({ version: 1, authority, issuedAt: now, expiresAt: now + 3600000 }), 'utf8'))
    const signature = b64(createHmac('sha256', secret).update(body).digest())
    cookie = `dsh-auth-${b64(createHash('sha256').update(authority).digest())}=v1.${body}.${signature}`
  }
} catch {
  /* 没有凭据文件就退回未认证请求，401 会明确报出来 */
}

let status = null
try {
  const response = await fetch(`${origin}/api/voice-input/status`, { headers: cookie ? { cookie } : {} })
  if (response.status === 200) {
    status = await response.json()
    check('宿主路由 /api/voice-input/status', true, `apiVersion ${status.apiVersion}`)
    const provider = (status.providers ?? [])[0]
    check('语音引擎', Boolean(provider), provider ? `${provider.id} · ${provider.phase}` : 'none')
    check('整理模型', Boolean(status.organizer && status.organizer.available), status.organizer ? `${status.organizer.provider}/${status.organizer.model}` : 'none')
  } else {
    check('宿主路由 /api/voice-input/status', false, `HTTP ${response.status}（插件未被启用，或 cookie 失效）`)
  }
} catch (error) {
  check('宿主路由 /api/voice-input/status', false, String(error && error.message))
}

/* 2/3/4) 浏览器半边 ---------------------------------------------------- */
const findBrowser = () => {
  const local = process.env.LOCALAPPDATA ?? ''
  const playwrightRoot = join(local, 'ms-playwright')
  if (existsSync(playwrightRoot)) {
    const builds = readdirSync(playwrightRoot).filter(name => /^chromium-\d+$/.test(name)).sort().reverse()
    for (const build of builds) {
      const exe = join(playwrightRoot, build, 'chrome-win', 'chrome.exe')
      if (existsSync(exe)) return exe
    }
  }
  const fallbacks = [
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Microsoft/Edge/Application/msedge.exe',
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
  ]
  return fallbacks.find(existsSync) ?? null
}

const browser = findBrowser()
if (!browser) {
  check('浏览器半边', false, '未找到 Chromium / Edge / Chrome，跳过页面渲染检查')
} else if (!cookie) {
  check('浏览器半边', false, '缺少浏览器会话密钥，跳过页面渲染检查')
} else {
  const debuggingPort = 9400 + Math.floor(Math.random() * 400)
  const profileDir = mkdtempSync(join(tmpdir(), 'vip-diagnose-'))
  const child = spawn(browser, [
    '--headless=new',
    `--remote-debugging-port=${debuggingPort}`,
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--disable-gpu',
    '--window-size=1707,1019',
    'about:blank',
  ], { stdio: 'ignore' })

  try {
    let version = null
    for (let attempt = 0; attempt < 40 && !version; attempt += 1) {
      await sleep(250)
      try {
        version = await (await fetch(`http://127.0.0.1:${debuggingPort}/json/version`)).json()
      } catch {
        /* 浏览器还没起来 */
      }
    }
    if (!version) throw new Error('调试端口未就绪')

    const socket = new WebSocket(version.webSocketDebuggerUrl)
    await new Promise((resolve, reject) => {
      socket.addEventListener('open', resolve, { once: true })
      socket.addEventListener('error', reject, { once: true })
    })
    let nextId = 1
    const pending = new Map()
    const events = []
    socket.addEventListener('message', event => {
      const message = JSON.parse(event.data)
      if (message.id && pending.has(message.id)) {
        pending.get(message.id)(message)
        pending.delete(message.id)
        return
      }
      if (message.method) events.push(message)
    })
    const send = (method, params = {}, sessionId) => new Promise(resolve => {
      const id = nextId++
      pending.set(id, resolve)
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    })

    const { result: { targetId } } = await send('Target.createTarget', { url: 'about:blank' })
    const { result: { sessionId } } = await send('Target.attachToTarget', { targetId, flatten: true })
    await send('Page.enable', {}, sessionId)
    await send('Runtime.enable', {}, sessionId)
    await send('Network.enable', {}, sessionId)
    const split = cookie.indexOf('=')
    await send('Network.setCookie', {
      name: cookie.slice(0, split),
      value: cookie.slice(split + 1),
      domain: '127.0.0.1',
      path: '/',
    }, sessionId)
    await send('Page.navigate', { url: `${origin}/` }, sessionId)
    await sleep(9000)

    const evaluate = async expression => (await send('Runtime.evaluate', {
      expression,
      returnByValue: true,
      awaitPromise: true,
    }, sessionId)).result?.result?.value

    const dom = JSON.parse(await evaluate(`JSON.stringify({
      buttons: [...document.querySelectorAll('.vip-trigger')].map(el => {
        const box = el.getBoundingClientRect()
        return { label: el.getAttribute('aria-label'), x: Math.round(box.x), y: Math.round(box.y) }
      }),
      hasModeChip: document.querySelectorAll('.vip-mode').length > 0
        || [...document.querySelectorAll('[title]')].some(el => /整理强度|Tidy strength/.test(el.getAttribute('title') || '')),
    })`))

    const exceptions = events
      .filter(event => event.method === 'Runtime.exceptionThrown')
      .map(event => String(event.params.exceptionDetails?.exception?.description ?? '').split('\n')[0])
    const slotConflict = exceptions.find(text => /already has a registration|is not declared/.test(text))
    check('浏览器控制台无 slot 注册异常', !slotConflict, slotConflict ?? '无异常')
    check('入口按钮已渲染', dom.buttons.length > 0, dom.buttons.length ? `aria-label「${dom.buttons[0].label}」@ ${dom.buttons[0].x},${dom.buttons[0].y}` : '没找到 .vip-trigger')
    check('整理强度标签', dom.hasModeChip, dom.hasModeChip ? '已渲染' : '未渲染')

    let handshake = null
    try {
      const response = await fetch(`${origin}/api/voice-input/status`, { headers: { cookie } })
      handshake = (await response.json()).client
    } catch {
      /* 忽略：上面的 status 已经报过 */
    }
    if (handshake) {
      const fresh = typeof handshake.at === 'number' && Date.now() - handshake.at < 120000
      check('页面握手版本', handshake.clientVersion === clientVersion && fresh,
        `clientVersion ${handshake.clientVersion}（期望 ${clientVersion}）· stage ${handshake.stage}${fresh ? '' : ' · 握手过期'}`)
    }
    socket.close()
  } catch (error) {
    check('浏览器半边', false, String((error && error.message) || error))
  } finally {
    child.kill()
    try {
      rmSync(profileDir, { recursive: true, force: true })
    } catch {
      /* Windows 上偶发占用，忽略 */
    }
  }
}

const failed = results.filter(item => !item.ok)
console.log('')
if (status?.client && results.length) {
  console.log(`最近一次页面握手：stage ${status.client.stage} · clientVersion ${status.client.clientVersion}`)
}
console.log(failed.length ? `结论：${failed.length} 项失败 —— 先看第一条 FAIL 指向的是宿主、加载、异常还是渲染。` : '结论：四层全通，入口应当可见。')
process.exit(failed.length ? 1 : 0)
