# Changelog

本项目的所有重要变更都记录在此。版本号遵循 [SemVer](https://semver.org/lang/zh-CN/)。

## [0.2.3] - 2026-11-30

### 变更

- 新增安装期兼容性检查：宿主缺少 `connection.fetch` 路由桥时直接给出可读报错（提示升级桌面端），而不是静默失败。
- `cordis.patch.yml` 注释更新：说明接管输入工具栏麦克风位与降级策略。

## [0.2.2] - 2026-11-30

### 新增

- `tools/diagnose.mjs`：一条命令四层自检（宿主路由 → 页面是否加载当前客户端版本 → 控制台 slot 异常 → DOM 是否渲染出按钮），DSH 升级后可直接定位断在哪一层。
- README 增加「入口自检」小节，说明端口取自 DSH 窗口地址。

### 变更

- 客户端入口注册改为降级链：`conversation.input.activity`（`priority: -1`，接管内置麦克风）→ 同名槽默认注册 → `conversation.composer.dock` 备用列表槽；每一级失败都会把 `stage: fallback:*` 上报宿主 `/api/voice-input/ping`，不再静默消失。
- `ctx.locale.register` 外层加 `try/catch`：语言包注册失败只退回内置中文文案，不影响入口渲染。
- 错误边界不再返回空节点，改为渲染 `Voice tidy: failed`，崩溃可见。

## [0.2.1] - 2026-11-28

### 修复

- 适配 DSH 单格位 slot 规则：同一 `conversation.input.activity` 内两个 `priority` 相同的注册会直接抛错，导致入口不渲染；改为显式 `priority: -1` 接管内置录音输入的位置。

## [0.2.0] - 2026-11-25

### 新增

- 英语支持：`ORGANIZER_PROMPTS` 双语整理提示词，英文规则覆盖口语填充词、断句、大写与列表结构，保留术语与代码标识符大小写。
- `promptLanguage()` 自动判定语种（配置优先，否则按 CJK 占比），也可通过 `language: zh | en` 强制。
- 客户端英文文案与 `locale/en.json`，界面跟随应用语言。

### 修复

- 宿主错误码（`asr-failed`、`no-engine` 等）在英文界面下也能映射到英文提示。

## [0.1.0] - 2026-11-25

### 新增

- 首个可用版本：`index.js` 提供 `/api/voice-input/status`、`/api/voice-input/transcribe`、`/api/voice-input/ping` 三条路由，串联 SenseVoice 本地转写与 LLM 整理。
- `client.js` 提供输入框工具栏麦克风：录音、波形、计时、三档整理强度（结构化 / 精简 / 原样），结果通过 `inputActions.insertText` 插入草稿。
- 三档整理强度记忆在 `localStorage`；录音 180 秒上限，超时自动结束。
