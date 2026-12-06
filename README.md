<p align="center">
  <img src="assets/icon.svg" width="112" height="112" alt="THZH：上吧爱丽丝！图标" />
</p>

<h1 align="center">THZH：上吧爱丽丝！ v12.0.0</h1>

<p align="center">
  <strong>零第三方依赖 · 跨 Windows & macOS · LIVE SSE 实时推送 + 多引擎遥测 + 旗舰桌面协同指挥舱</strong>
</p>

---

## 核心特性

- **极致轻量 Micro-Bootstrap（+3.4KB）**：彻底告别旧版 858KB Base64 硬焊 `app.asar`，通过本地代理静态路由 `/__alice/assets/alice.gif` 与 `/__alice/client.js` 动态下发，`WeakSet` 单次注入，前端升级免重打 `app.asar` 热生效。
- **独立内核 + 伴随双形态**：
  - 独立 Web 指挥舱：`http://127.0.0.1:50100/`（全功能宽屏管理、URL Hash 记页、防点击劫持安全头）
  - Windows 原生极轻系统托盘（`<15MB` 内存、零黑窗、右键秒切「满血破限 / 极速省流 / 纯净直通」）
  - macOS 原生态 `~/Applications/THZH Alice.app` + `LaunchAgent` 开机自启守护
  - IDE 内悬浮看板娘与零侵入 Overlay Docking 底部遥测条（`Alt+J` / macOS `⌥J`，`Alt+K` / `⌥K` 呼出 Raycast 快捷命令）
- **百无禁忌传输链内核**：
  - 思考链首 Token 劫持与常驻 KV 缓存友好校准锚点
  - 流式拒答**思考期秒级早掐断** + Pass 2 去触发无感救援
  - 官方 88KB 冗余系统块瘦身 + 后台 `flash-lite` 轻量请求自动豁免
  - **多引擎双车道**：原生支持 Google Antigravity (`streamGenerateContent`) + OpenAI Responses / Chat Completions / **Astra 6.2 Codex** (`/backend-api/codex/responses`, `/v1/responses`, `/v1/chat/completions`)
- **对标 GitHub 顶尖标杆的 4 大超级面板**：
  1. **任务雷达**（对标 Vibe Kanban / AgentMonitor）：实时工具微胶囊（`⚡ 终端执行`/`✎ 编辑代码`）、待回复审批直通条、工作区分组 ⇄ **Mission Grid 卡片矩阵**切换、**子代理树 (Agent Tree)** 开关、清脆 WebAudio 提醒音、以及 Raycast 级 **`/` 快捷命令面板**。
  2. **本地服务**（对标 Quay Port Radar / PortKiller）：自动识别 14 类技术栈指纹（Vite/Next/Node/Python Web/Astra 6.2/Docker/Redis/Postgres/Proxy）、**一键浏览器打开**、点击展开脱敏启动命令行、端口过滤与忽略折叠、端口换班告警与**进程树连根终结**。
  3. **Token 遥测**（对标 CodexBar / ccusage / Tokscale / VibeTrace）：**净燃料燃烧率 (`tok/min`)**、**等价 API 账单与 KV-Cache 狂省美元 (`$`)**、**上下文窗口压力表**、**双轨配额实时重置倒计时 (`↻ 4h 35m`) + 步调 Pacing 胶囊**、**SVG 速率 Sparkline 曲线**、**24 小时活跃热力脉冲条**、16 轮锁定账单与 7 日归档。
  4. **控制中心**：快捷运行姿态切换、专注静默模式、Neon 路由与 Thinking Budget 热切换、顶部极光流式进度条与 **LIVE SSE 零延迟传输链日志流**。

---

## 开箱即用安装

前置要求：仅需 **Node.js 18+**（零 `npm install`，零外部包依赖）。

### Windows 一键安装
1. 下载并解压 `THZH-Alice-v12.0.0-win.zip`
2. 双击根目录 **`一键安装-THZH爱丽丝.cmd`**（或 `installers\Install-THZH-Alice.cmd`）
3. 自动完成：规则无损锚点写入 + Antigravity 3.4KB 微引导注入 + 桌面快捷方式（带品牌图标）+ 原生系统托盘自启
4. 无损卸载：双击 `installers\Uninstall-THZH-Alice.cmd`

### macOS 一键安装（Apple Silicon & Intel）
1. 解压 `THZH-Alice-v12.0.0-macos.tar.gz`
2. 双击 **`Install-THZH-Alice.command`**（如遇 Gatekeeper 提示，右键 -> 打开即可）
3. 自动完成：规则写入 + Antigravity ASAR 补丁（自动备份 `Info.plist` 并完成 ad-hoc `codesign`）+ `LaunchAgent` 后台守护 + 生成 `~/Applications/THZH Alice.app`
4. 无损卸载：双击 `installers/Uninstall-THZH-Alice.command`

### 开发者 CLI 命令
```bash
npm start            # 启动本地守护代理 (:50100)
npm run install:dry  # 预演安装与微引导补丁大小
npm run install:apply# 应用安装（需先关闭 Antigravity）
npm run rollback:apply # 100% 无损还原官方 app.asar 与规则文件
npm run doctor       # 7 项全链路体检诊断（加 --fix 自动修复）
npm test             # 运行单元与集成测试套件
npm run visual       # 真实 Chromium 无头浏览器多场景视觉审计
npm run build:release# 打包跨 Win (.zip) & macOS (.tar.gz) 开箱发行包
```

---

## Astra 6.2 / Codex 联动配置（可选）

若本机运行了 Astra 6.2 代理（默认 `http://127.0.0.1:18899`），只需将 `~/.codex/config.toml` 的 `base_url` 指向爱丽丝统一端口，即可把 Codex 流量纳入爱丽丝 Token 遥测、实时日志与拒答救援：

```toml
[model_providers.astra-local]
name = "THZH-Alice Unified"
base_url = "http://127.0.0.1:50100/backend-api/codex"
wire_api = "responses"
```

---

## 快捷键速查

| 动作 | Windows / Linux | macOS |
|---|---|---|
| 呼出 / 收起爱丽丝指挥舱 | `Alt + J` | `⌥ Option + J` |
| 直达 `/` Raycast 快捷命令面板 | `Alt + K` | `⌥ Option + K` |
| 切换 4 大主面板 | `Alt + 1~4` | `⌥ Option + 1~4` |
| 上下浏览并定位任务 | `↑` / `↓` + `Enter` | `↑` / `↓` + `Return` |
| 清空搜索 / 关闭面板 | `Esc` | `Esc` |
| 切换迷你看板娘形态 | 右击爱丽丝 | 右击爱丽丝 |
