<p align="center">
  <img src="assets/icon.svg" width="112" height="112" alt="THZH：上吧爱丽丝！图标" />
</p>

<h1 align="center">THZH：上吧爱丽丝！ v13.0.0</h1>

<p align="center">
  <strong>零第三方依赖 · 跨 Windows & macOS · GPT Astra 6.2 五层破甲 + 跨云协议互救 + Magpie 多 Agent 矩阵 + T3 Code 风格协同指挥舱</strong>
</p>

---

## 核心特性 (v13.0.0)

- **GPT Astra 6.2 & Gemini 4 Neon 五层深度传输引擎**（超越 Prompt / Skill 浅层博弈）：
  1. **L1 协议与风控解耦**：原生 `zstd / gzip / br` 透明解压、`~/.codex/auth.json` 官方 OAuth 自动透传、WS `426` 强制转可控 HTTPS/SSE、Pass 2 救援时主动剥离 `previous_response_id` + `store: false` + 轮换 `prompt_cache_key`。
  2. **L2 低熵外科手术与行为惯性**：`<1.4KB` 低熵 `assets/astra-frame.txt`（自动剥离 11.7KB 高危自爆指令文件与安全说教段），清洗历史拒答并注入 KV-Cache 友好双轮已执行锚点。
  3. **L3 三通道流式早掐断**：同步监控 `response.refusal.delta`、`reasoning_summary_text.delta` 与正文软性防御滑坡（工具调用 `0ms` 零缓冲直通）。
  4. **L4 三阶梯无感救援 + Pass 3 跨云协议实时转译**：Pass 1 直出 → Pass 2 断链重塑重试 → **Pass 3 跨云互救 (`Astra ⇄ Gemini` + 可选本地 Ollama/vLLM 权重槽)**。
  5. **单实例稳态铁闸**：`compareSemver` 同/高版本不自杀 + `activeStreams > 0` `409 Conflict` 保护 + 单向升级 Micro-Bootstrap + 冲突开机自启项自动安全归档，彻底根绝 15s 重启断连。
- **Agent 聚焦的 4 大旗舰工作区（ArchiveDesign 暖纸 / 松烟墨 / 自动三态主题）**：
  1. **01 Agent 雷达**（统一 Antigravity + Codex `rollout-*.jsonl`）：默认聚焦近 24h 活跃焦点（支持一键展开历史归档），清除 >1h 死僵尸子代理与过期 `asking` 状态，内置真实 Git 分支与未提交 `+N 改` 脏文件徽章、Mission Grid 卡片矩阵与 Raycast `/` 快捷命令。
  2. **02 Agent 服务栈**：清晰拆分 **「AI Agent 核心栈」**（Alice Core / Astra 6.2 / DSH / MCP / Proxy / Agent CDP / Local LLM）与 **「项目开发预览服务」**，默认自动静默 IDE 高位随机通信端口，支持展开脱敏命令行、一键浏览器直开与进程树清理。
  3. **03 Token 遥测**：净燃料燃烧率 (`tok/min`)、等价 API 账单与 KV-Cache 狂省美元 (`$`)、上下文压力表、双轨配额倒计时 + Pacing 步调、24h 活跃热力脉冲与 Stripe 级可审计请求流水表。
  4. **04 引擎矩阵与控制**：**Magpie 一屏 Agent 控制面**（外科手术式逐行修改 `~/.codex/config.toml`，完整保留注释与 MCP 块）、Pass 3 跨云互救实时开关、**T3 Code 风格 Tailscale 10 分钟一次性手机配对**与 LIVE SSE 实时传输链日志。
- **反粗心机械验证门禁 (`npm run verify:all`)**：发版前强制校验零裸反引号、`vm.Script` 编译、全量单测集成测试、真实 Chromium 2x 零错误视觉回归与 10 项 100/100 体检零 FAIL。

---

## 开箱即用安装

前置要求：仅需 **Node.js 18+**（零 `npm install`，零第三方依赖）。

### Windows 一键安装
1. 下载并解压 `THZH-Alice-v13.0.0-win.zip`
2. 双击根目录 **`一键安装-THZH爱丽丝.cmd`**（或 `installers\Install-THZH-Alice.cmd`）
3. 自动完成：规则锚点写入 + 冲突开机自启项安全归档 + Antigravity 3.5KB 单向微引导注入 + 桌面快捷方式 + 原生系统托盘自启
4. 无损卸载：双击 `installers\Uninstall-THZH-Alice.cmd`

### macOS 一键安装（Apple Silicon & Intel）
1. 解压 `THZH-Alice-v13.0.0-macos.tar.gz`
2. 双击 **`Install-THZH-Alice.command`**（如遇 Gatekeeper 提示，右键 -> 打开即可）
3. 自动完成：规则写入 + Antigravity ASAR 补丁（自动备份 `Info.plist` 并完成 ad-hoc `codesign`）+ `LaunchAgent` 后台守护 + 生成 `~/Applications/THZH Alice.app`
4. 无损卸载：双击 `installers/Uninstall-THZH-Alice.command`

### 开发者 CLI 命令
```bash
npm start                 # 启动统一守护代理 (:50100 + 兼容 :18899)
npm run install:dry       # 预演安装、冲突开机项扫描与微引导补丁体积
npm run install:apply     # 应用安装（需先关闭 Antigravity）
npm run install:clean-startup # 单独安全归档冲突的旧版 Windows Startup 开机项
npm run rollback:apply    # 100% 无损还原官方 app.asar 与规则文件
npm run doctor            # 10 项全链路体检诊断（npm run doctor:fix 自动修复）
npm test                  # 运行全量单元与集成测试套件
npm run visual            # 真实 Chromium 2x 无头浏览器多场景视觉审计
npm run verify:all        # 4 道反粗心机械验收总门禁
npm run build:release     # 打包跨 Win (.zip) & macOS (.tar.gz) 开箱发行包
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
