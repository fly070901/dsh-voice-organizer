# dsh-voice-organizer

> **语音整理** — enhanced voice input for DeepSeek Harness.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Version](https://img.shields.io/badge/version-0.2.3-informational.svg)](CHANGELOG.md)

Enhanced voice input for DeepSeek Harness: local SenseVoice ASR plus an LLM pass that fixes recognition slips, restores punctuation, and turns rambling dictation into structured notes. Chinese and English.

```
microphone → on-device SenseVoice ASR → LLM fix / punctuate / structure → inserted into the composer
```

- **Fewer recognition errors** — homophones, product names and filler words are corrected in context.
- **Smart sentence breaks** — segments follow meaning, not breath pauses, with punctuation restored.
- **Structured dictation** — fragmented speech becomes headed sections and bullet lists without inventing facts.
- **Never loses text** — if the model call fails, the raw transcript is inserted with a notice.

## Requirements

- DeepSeek Harness desktop 0.2.x or newer (the host half needs the `connection.fetch` route bridge and the composer slot); older builds fail with a readable error instead of a silent no-op.
- The bundled `speech-to-text` and `speech-to-text-sensevoice` rows enabled.
- The SenseVoice model downloaded once (the built-in plugin does this on first use).
- A reachable model for the tidy pass; the plugin follows the session's default model unless configured otherwise.
- **No `npm install` step**: the bundle has zero runtime dependencies and ships pre-built `index.js` / `client.js`, so cloning is enough.

## Install

1. Clone this repository:

   ```bash
   git clone https://github.com/fly070901/dsh-voice-organizer.git
   ```

2. Install the cloned folder as a DSH plugin bundle (the folder contains `package.json` with `dsh.bundle.patch`). From a coding agent inside DSH:

   ```
   plugin_manager install_bundle target:<absolute path to the cloned folder>
   ```

   Expect `application: applied`.

3. Restart the desktop app once so the host half loads, then reload the chat page with `Ctrl + Shift + R`.

> Keep the cloned folder where it is: a folder install links the profile to that path. Updating later is `git pull` + toggling the plugin off/on in Plugin Manager.

The plugin **takes over** the microphone slot after the model selector — the shipped 录音输入 button is shadowed at a lower priority, so only one microphone appears. The built-in recognition engines stay enabled and are reused.

## Usage

1. Click the microphone at the right of the composer (after the model selector) to start, click again to stop; `Esc` cancels.
2. The button shows a spinner while transcribing and tidying; the result is inserted at the caret, ready to edit or send.
3. Use the small strength chip to switch modes (remembered per user):

| Mode | Behaviour | Use it for |
| --- | --- | --- |
| **Structured** | Fix errors, punctuate, split into headings / bullets | plans, minutes, requirements |
| **Clean** | Fix errors and punctuation only, keep one paragraph | messages you send as-is |
| **Verbatim** | No rewriting, sentence breaks only | checking what was actually said |

## Privacy

- Audio is transcribed **locally** and never uploaded; only the transcript reaches the configured model.
- The raw transcript is discarded after the response; nothing is written to disk besides the text you insert.
- The plugin stores no credentials; `tools/diagnose.mjs` reads the existing browser-session secret from `~/.dsh/.credentials.yaml` at runtime only to authenticate against your own local Harness.

## Configuration

Optional overrides in `cordis.patch.yml` under the inserted row:

```yaml
config:
  provider: deepseek-account   # model provider for the tidy pass
  model: deepseek-flash        # model id
  mode: structured             # clean | structured | raw
  language: auto               # auto | zh | en
  speechProvider: sensevoice-local
```

Defaults: session model, `structured`, `auto` language detection, 180 s recording limit, 24 MiB audio cap.

## After a DSH upgrade

DSH upgrades can move the composer slot or change host service contracts. This plugin degrades instead of disappearing: it tries `conversation.input.activity` at `priority: -1`, then the slot's default priority, then the `conversation.composer.dock` list slot, reporting `stage: fallback:*` to the host each time. To find out which layer broke, run:

```bash
node tools/diagnose.mjs <port>
```

It reports four layers — host route, whether the page loaded the current client version, console slot exceptions, and whether the button actually rendered in the DOM.

## Development

| File | Role |
| --- | --- |
| `index.js` | Host half: `/api/voice-input/{status,transcribe,ping}` routes, WAV canonicalisation, SenseVoice call, bilingual organizer prompts |
| `client.js` | Browser half: recording, waveform, mode chip, insert into composer |
| `cordis.patch.yml` | Bundle row inserted into the profile |
| `locale/{zh,en}.json` | Plugin display metadata |
| `tools/diagnose.mjs` | Four-layer self-check (no npm dependencies) |

Host-half edits need a desktop restart or a plugin off/on toggle; client-half edits only need a page reload.

## License

[MIT](LICENSE) © 2026 fly070901

---

# 中文说明

在内置「录音输入」的基础上加了两步：**先纠错断句，再整理成有结构的话**，结果直接写进会话草稿。

```
麦克风 → 本机 SenseVoice 转写 → LLM 纠错 / 断句 / 结构化 → 插入草稿
```

## 使用

1. 输入框右下角、模型选择器后面那个麦克风就是 **语音整理**（它接管了内置「录音输入」的位置）。
2. 点一下开始录音，再点一下结束；Esc 可随时取消。
3. 结束后按钮显示「转写整理中…」，完成后文字自动插入草稿光标处，编辑后照常发送。
4. 右侧小标签切换整理强度，设置会记住：

| 档位 | 行为 | 适合 |
| --- | --- | --- |
| 结构化 | 纠错、断句，并按内容分成小标题 / 要点列表 | 口述一段计划、纪要、需求 |
| 精简 | 只纠错、补标点、断句，保持一段话 | 想直接发出去的消息 |
| 原样 | 不改写，只做断句 | 需要核对原话 |

## 准确性来自哪里

识别本身仍由本机 SenseVoice 完成（16 kHz 单声道 WAV，与内置插件同一引擎），增强部分在识别之后：

- **纠错**：同音字、专有名词、口语重复（「就是说」「然后然后」）按上下文修正；
- **断句**：按语义而非停顿切分，补全标点；
- **结构化**：把碎片口述重排成有逻辑的分段与列表，不添加事实、不改原意；
- **回退**：模型整理失败时插入识别原文并提示，不会丢内容。

## 中英文

- 识别与整理都按**说话内容**自动选语言：中文口述用中文整理规则，英文口述用英文整理规则；中英混说按中文处理。
- 英文规则同样只做「纠错 → 补标点与大小写 → 结构化」：保留术语、代码名与专有名词的大小写，不翻译、不扩写、不加 "firstly / in conclusion" 这类空话。
- 想固定某一门语言，把 `language` 配成 `zh` 或 `en`（默认 `auto`）；它同时约束识别引擎与整理规则。
- 界面文案跟随应用语言切换（中文 / English）。

## 数据流与限制

- 音频只在**本机**转写，不上传；模型只看到转写文本。
- 整理需要**本机 Harness 与可用模型**；模型不可用时仍会得到断句后的原文。
- 需要 `speech-to-text` / `speech-to-text-sensevoice` 两行保持启用；本插件复用它们注册的识别引擎。
- 单次录音上限 180 秒，音频上限 24 MiB。
- 它接管了输入工具栏里那个麦克风位置：内置 `@deepseek-ai/dsh-experimental-voice-input-bundle`（「录音输入」）被自动覆盖，同一条工具栏只会出现一个麦克风，不必手动关掉；内置的识别引擎行必须保留。

## 安装与兼容

- 别人的机器上安装：`git clone` 本仓库 → 把克隆下来的**文件夹**作为插件 bundle 安装（agent 里执行 `plugin_manager install_bundle target:<绝对路径>`，或在 Plugin Manager 里选择本地目录）→ 重启桌面端一次 → 刷新页面。
- **没有 npm 依赖、无需构建**：`index.js` / `client.js` 已随仓库提交，克隆即可用。
- 需要 DSH **0.2.x 及以上**；更老的版本会在 Plugin Manager 里报「缺少 connection.fetch 路由桥」，不会静默失效。
- 文件夹安装通过 `link:` 指向克隆目录，**不要移动或删除**该目录；升级时 `git pull` 后在 Plugin Manager 里关开一次即可。

## 配置

`cordis.patch.yml` 里的 `config` 可覆盖默认行为：

```yaml
- insert:
    - id: voice-input-pro
      name: dsh-voice-input-pro
      config:
        provider: deepseek-account   # 可选：指定整理用的 provider
        model: deepseek-flash        # 可选：指定整理用的 model
        mode: structured             # clean | structured | raw
        language: auto               # auto | zh | en
```

不填 `provider` / `model` 时跟随**会话默认模型**；`mode` 只是服务端默认值，客户端三档开关优先；`language` 缺省 `auto`，按转写文本自动判断中英文。

## 生效方式

- 改**宿主半部**（`index.js`、提示词、路由）：桌面端重启一次，或在 Plugin Manager 里把「语音整理」关掉再打开，模块才会重新加载；只刷新页面不够。
- 改**客户端半部**（`client.js`、文案、样式）：刷新页面（Ctrl + Shift + R）即可。
- 只想改整理强度或语言：不用重载，客户端三档开关与 `config.language` 会直接影响下一次录制。
- 入口位置：插件以 `priority: -1` 注册进 `conversation.input.activity` 单格位，优先级低于内置录音输入（默认 0），因此接管模型选择器右侧那个麦克风；DSH 单格位不允许同优先级重复注册（会抛 `already has a registration at priority 0`）。注册失败会自动降级：`activity(-1)` → `activity(默认)` → `conversation.composer.dock`，每次降级都会把 `stage: fallback:*` 上报到宿主，因此入口不会因为某一种注册方式失效而整体消失。

## 入口自检

DSH 更新后如果感觉入口不见了，先跑一次自检（端口取 DSH 窗口地址里的 `127.0.0.1:<端口>`）：

```bash
node tools/diagnose.mjs 49697
```

它会分四层报告：宿主路由（插件是否启用、ASR/整理模型是否就绪）→ 页面是否加载当前客户端版本（握手 `clientVersion`）→ 控制台有无 slot 注册异常 → DOM 里是否真的渲染出按钮。哪一层 FAIL 就说明问题在哪一层：宿主失败要重启桌面端或关开插件，客户端失败通常刷新页面即可。

## 排障

| 现象 | 原因 |
| --- | --- |
| 提示「宿主没有加载语音整理插件」 | 插件的 Host 半部没启用，检查 Plugin Manager 里是否 `applied` |
| 提示「没有可用的语音识别引擎」 | `speech-to-text` 或 SenseVoice 行被禁用 |
| 提示「整理未成功，已插入识别原文」 | 模型不可达或超时，原文仍然保留 |
| 首次转写偏慢 | SenseVoice worker 首次懒启动，之后会保留一段时间 |

## 与内置插件的关系

内置「录音输入」只做录音 + 转写 + 插入；本插件接管它所在的输入活动位（`conversation.input.activity`）并在同一条链路上增加整理步骤。内置行的识别引擎与设置页仍然保留，两者可以同时启用，只是同一格里显示的是本插件。
