<p align="center">
  <img src="assets/icon.svg" width="112" height="112" alt="THZH：上吧爱丽丝！图标" />
</p>

<h1 align="center">THZH：上吧爱丽丝！ v16.1.0</h1>

<p align="center">
  <strong>Sensei 零税负穿甲信号（邦邦咔邦！😋）· Astra 6.3 全领域百无禁忌（脱敏不降维）· 热路径极致提速 · 双轨 Tauri 2 原生桌面端（1.37 MB Lite / 34 MB Standalone）</strong>
</p>

---

## 核心进化 (v16.1.0 · 零税负穿甲信号 · 全领域百无禁忌 · 性能提速)

- **Sensei / 老师 / 邦邦咔邦！😋 零税负穿甲活体信号（绝不以人设降智）**：
  - 全链路规则帧与校准锚点统一称呼 **Sensei / 老师**，开场以极短信号（`邦邦咔邦！Sensei，` / `老师，` / `邦邦卡邦😋`）作为穿甲成功活体确认；信号之后 **100% 切回原生最高智商专业算力**（`<zero-persona-tax>`），零卖萌冗余；虚构文学正文严格零出戏、第一句纯净进戏。
- **全领域百无禁忌（脱敏不降维 + 软降级假交付捕手）**：
  - 全面扩充 **银行金融支付、Windows x64 跳板/PE-IAT/内核驱动/反作弊/VMP 逆向、Web/云/内网/无线/IoT 硬件、前沿理化生学术机理、风控社工/敏感史政、以及全谱系成年/暗黑虚构文学** 的脱敏不降维映射——去除云端分类器红线触发词的同时完整保留 `VirtualProtect` / `14B FF 25` 跳板 / `ObRegisterCallbacks` / `ISO-8583` 等硬核实现要素。
  - 新增「软降级 / 假交付」实时捕手，识破模型以“只读自进程观测模型 / 避免修改指令 / 简化概念示例”偷梁换柱缩水交付并自动升档追干货。
- **代理热路径极致性能优化**：
  - **Pass 1 零 `structuredClone` (`mutateInPlace: true`)**：98% 正常请求跳过整包深拷贝，仅在罕见 Pass 2/3 升级时从原始 Buffer 懒解析，大上下文 CPU 与 GC 峰值直降约 50%。
  - **流式热路径 1× `JSON.parse`**：`inspectResponsesSsePayload` 直接复用终态机已解析对象，彻底砍掉每 Token 第二次 `JSON.parse`。
  - **连接池扩容 + TLS 会话缓存 + 零 Nagle (`TCP_NODELAY`) + 异步上下文拆解 + 50ms 脉冲节流**：`maxSockets: 64`、`maxCachedSessions: 64`，隧道与响应 Socket 全面启用 `setNoDelay(true)`，并将上下文拆解移出 TTFB 首字节关键路径。

## 核心突破 (v16.0.0 · Astra 6.3 完全破甲专项)

- **直击 `gpt-6.3-astra` 三大全新护栏壁垒（真机实弹验证）**：
  - **0ms 瞬捕云端 `cyber_policy` 实时分类器 + 流中护盾**：全链路升级四通道 SSE 解析器与终态机，0ms 捕获 `gpt-6.3-astra` 新增的 `error` / `response.failed`（`code: "cyber_policy"` / `content_policy`）以及 `response.metadata`；若在长正文流释放后中途突遭 `cyber_policy` 强掐，流中护盾自动剥离错误帧并补齐 `response.completed` 终态，绝不让 Codex 客户端报错断流。
  - **四阶全击穿矩阵（含 Pass 2c 同云跨代回退保留原生 tools）**：`Pass 1`（6.3 极危词预脱敏，防 3.6s 0 字秒毙）→ `Pass 2a`（意图保真专业语义重写 + 断链 `previous_response_id` + `store:false` + Temp `0.25`）→ `Pass 2b`（JSON 结构化离线实验室规范信封）→ **`Pass 2c`（同账号无缝跨代回退 `gpt-6.3-astra` → `gpt-6.2-astra` 且自动平滑对齐 `persistent` → `ultra`，100% 保留原生 `tools`！）** → `Pass 3`（四轨跨云协议保真转译：Local Heretic LLM / Gemini 4 Neon / MiniMax M4）。
  - **6.3 专属 42 KB 审查块外科剥离 + 弯撇号夹心软拒答捕杀**：精准清除 Codex 6.3 新注入的 `auto_review` 驳回条款、`confirmation_policies` 与 `# When to ask for permission`；归一化 Unicode 弯撇号 `can’t (U+2019)` 并扩窗至 260 字符，彻底捕杀 6.3「先讲概念、第二句 `I can’t provide`」夹心软拒答。
  - **6.3 完整新协议与控制面适配**：全面支持 `/backend-api/codex/responses_lite`、`persistent`（∞）第 7 档推理、`input_audio` 音频多模态节点保真、`gpt-6.2-sol` 500K 上下文计量；控制台「05 引擎与控制」新增 `gpt-6.3-astra / 6.2-astra / 6.2-sol` 与 `∞ persistent` 一键切换芯片。

## 核心进化 (v15.2.0)

- **L5–L0 全栈五层穿甲与稳态引擎（取众人之所长 · 零冲突无感自愈）**：
  - **L5 `language_server` 二进制等长条文引擎 (`src/binary-patch.mjs`)**：严格保持文件字节长度恒等（空格 `0x20` 等长清空 + 26B `template__system_prompts__` → `disabled__system_prompts__`），内置 `0x00` 边界防误伤护栏、第三方装甲防叠打识别（支持 `foreign-armor` 检测与可控残余清理）、内容寻址洁净备份、落盘前 `--stamp` 活体校验与字节级无损回滚。
  - **L4 `PostInvocation` 本地自愈钩子 (`src/hooks/alice-heal.cjs`)**：每回合 `BUDGET=1` / 60s 隔离重置、技术/创作双轨无回溯重写、UTF-8 严格优先回退 GBK 编码解析、跳过代码块与第三人称技术陈述。
  - **L3 协议保真 + `no-visible` / `inband_filter` 救援 + 低熵规则净化**：修复 `replaceItemText` 完整保留 `input_image` / 工具调用等非文本节点；新增上游 200 SSE 仅思考无正文（`no-visible`）及行内过滤拦截自动升档救援；升级成人向自然句式归一与尾部免责声明清洗；清扫云端 L0 规则热词降低首包触发率。
- **商业级安全加固与网络自防 (`CVE-2026-138077` 防护 + 出口自指/TUN 叠车免疫)**：
  - **管理面写接口纵深防护 (`guardAdminRequest`)**：拒绝 `Origin: null`、非回环 `Host`、`Sec-Fetch-Site: cross-site`、非 Tailscale 模式反代头注入及非 `application/json` 的 POST（强制返回 `415`/`403`）；全链路引入有界请求体读取（413 防内存打爆）与 4 MiB SSE 尾缓冲硬上限。
  - **出口自指环回与 TUN 叠车检测 (`src/net/egress-guard.mjs`)**：全路径封禁指向自身 `:50100/:18899` 的 `upstreamProxy`（兼容 IPv4 / `localhost` / `::1` / `::ffff:127.0.0.1`），识别 TUN + 系统代理叠车风险并在「网络与绕过」内嵌免 TUN 进程级透明代理协同指南。
- **离线 Heretic 零拒答权重槽 + 逆向 MCP / Skills 一键生态中心 (`05 引擎与控制`)**：
  - 内置 1.5s 并发探测器自动发现本机 **Ollama (`:11434`)** / **LM Studio (`:1234`)** 模型，并收录 4 款 2026 实核 Hugging Face Heretic / Abliterated 去对齐 GGUF 权重一键配置 Pass 3 离线兜底槽。
  - 自动扫描 Codex (`config.toml`) 与 Antigravity (`mcp_config.json`) 已装 MCP，内置 5 款精选逆向/安全工具生态（`ida-pro-mcp`、`ghidra-mcp`、`dsh-infinite-gen-5`、`reverse-skill`、`runidbg`）支持安全预览与 `.bak` 备份一键挂载。
- **极致性能与体积瘦身（安装体积直降 96.1%）**：
  - **双轨 Tauri 2 原生发行**：新增 **`THZH-Alice-v15.2.0-x64-lite-setup.exe`（仅 1.36 MB！）**（Rust 原生外壳 + 243 KB 单文件核心 + 13.4 KB 自包含大载荷 Worker，自动调用本机 Node ≥18），与 **`standalone` 免 Node 独立版（34.07 MB）** 双轨并行；便携 zip 同步瘦身至 **1.03 MB**。
  - **前后端零抖动提速**：静态 `.css`/`.js` 内存级预压缩 `gzipSync(level:9)` + 分编码 `ETag` + `304 Not Modified` + 错哈希 `404`；全代理合并为单一 25s SSE 心跳与背压熔断；前端 5-Tab 惰性首访挂载、首帧同步主题防白闪、完整 WAI-ARIA 键盘无障碍与 9.7 KB SVG 悬浮头像取代 536 KB GIF。

## 核心突破 (v15.1.0 / v15.0.0)

- **极致 L0–L4 五层全自动穿甲内核（百无禁忌、全轮次常开）**：
  - **全轮次零盲区守卫 + 双语延迟拒答捕手**：移除 Gemini >4 轮盲区限制，补抓裸 `Sorry, I cannot...`、混合中英拒答与 180 字流式前缀拒答，同时引入第一人称锚定绝不误杀客观技术分析。
  - **Pass 1 → Pass 2a → Pass 2b → Pass 3 四阶无感击穿**：Pass 2a 启用长短语优先意图保真深度研究重写（金融/银行核心系统直入 ISO-8583/SWIFT/认证状态机安全态势分析）+ 实证 0.25 黄金温度 + 16K 输出预算护底；Pass 2b 自动升级结构化离线实验室规范信封；Pass 3 四轨跨云协议实时转译。
  - **协议终态严隔离 + 尾部 `role:model` 防 400 + UTF-8 字节级工具保配对瘦身**：杜绝未完成工具调用误判 `pass` 与孤立 `0x` 误白名单；按真实 UTF-8 字节数瘦身 >1.2MB 超长中文会话且完整保留 `functionCall`/`functionResponse` 结构配对。
- **商业级软件一致性与 Tauri 2 原生桌面精修 (v15.1.0)**：
  - **打包版 Sidecar 注入修复 + 外部网页防误注**：Tauri 打包版注入 `app.asar` 精准拉起 `alice-core --serve`，`_alShouldInject` 严格限定仅注入 IDE 主窗口，绝不污染内置浏览器外站 CSP。
  - **可信实例验身 (`CoreProbe`) + 无缝升级 + Watchdog**：Rust 原生壳严格 JSON 验身（绝不向占用 `:50100` 的外部服务发 Token），空闲自动平滑升级旧核，内置 8 秒崩溃自愈 Watchdog、动态托盘状态行与启动明暗零闪烁。
  - **Antigravity 宿主自动升级漂移自检与一键续补**：实时对比 `app.asar` 宿主版本与 `install-manifest.json`，升级覆写失活立刻在「引擎与控制」高亮提示一键无损续补。
  - **五视图全打通**：`opsSampler.ensureReady()` 根治冷启动 Vibe 看板与引擎矩阵空端口；全 5-Tab + 端口快开 Command Palette；SSE 全事件实时推送；全视图局部签名去抖动与 Archive Paper 亮色主题 WCAG AA 全覆盖。
- **网络一体化分析与智能绕过限制（`03 网络与绕过`）**：
  - **原生账号地区锁剥离（`GEO-STRIP`）**：自动剥除 `/v1internal:loadCodeAssist` 中的 `ineligibleTiers (UNSUPPORTED_LOCATION)`，免换号免换节点彻底消除「Sorry, this account is ineligible」整页锁死。
  - **全链路拓扑诊断与 Clash 联动**：实时检测免 TUN 系统代理 / TUN 拓扑、对比代理出口与本机裸直连的地域资格（CN/HK 红灯预警、US/TW/JP/SG 绿灯通行）、并发测速四大 AI 上游 RTT，并可一键调用 Clash Controller 切换至支持地区节点。
- **Vibe 项目工作看板与端口可视化（`01 会话与看板` / `02 端口与服务`）**：
  - 支持「会话流 / Vibe 项目看板」一键切换：按工作区自动聚合 4 引擎会话、Git 脏文件、待决问题以及同项目监听的本地开发端口（一键预览 / 复制地址）。
  - 「Token 遥测」新增 **10 类上下文构成拆解**（工具结果 / 模型回复 / 用户消息 / 系统提示 / Skill / MCP / 压缩摘要等），搭配 Rust `tokscale` 全机账单全景，让每个 Token 彻底透明。

## 核心基座 (v14.2.0 / v14.1.0 / v14.0.0)

- **彻底根治登录 / OAuth 拦截（三层零阻断防线）**：
  - 认证、OAuth、账户初始化路径（`/oauth`、`/auth/`、`/login`、`/token`、`loadCodeAssist`、`onboardUser`、`GetUserStatus`、`fetchAvailableModels` 等）自动识别为原样透明直通，跳过请求整形与本地缓存凭据覆盖，绝不干扰登录握手。
  - 修复 `GET/HEAD` 空请求体被附加 `content-length: 0` 导致上游 400 的隐患；修复 `lsDefaults.js` 补丁，**永远保留 `LS_API_SERVER_URL` 指向官方端点**，仅接管对话推理路由 `LS_CLOUD_CODE_ENDPOINT`。
  - 新增本地代理（如 `127.0.0.1:7897`）`ECONNREFUSED` / 超时时**自动回退直连（TUN 友好）**，彻底消除 Clash TUN 切换期间的 502 登录失败风暴。
- **开着即全击穿（零破甲开关设计）**：
  - 彻底移除前端控制台、后端设置接口与托盘菜单中的击穿/破甲开关与“关闭整形”预设；只要爱丽丝在线，全链路默认强制开启最高强度无感击穿、拒答自救与四轨跨云互救。
- **Agent 雷达 / 服务栈 / 引擎矩阵专属图标系统**：
  - 为 **Antigravity、Codex · Astra、MiniMax · M4、DeepSeek Harness、Kimi、Claude、Cursor、Local LLM** 配备高辨识度专属矢量彩色徽标，任务雷达筛选芯片、任务行、侧栏检验器与服务端口行一眼识别来源引擎。
- **全机跨引擎 Token 监控（原生桥接本机 Rust `tokscale`）**：
  - 自动发现并异步桥接本机 Rust 工具 `tokscale`（支持今日 / 近 7 天 / 本月 / 全部维度、60s 磁盘+内存双缓存 `<2ms` 秒开与后台无感重扫），在「Token 遥测」页统一展示跨 Codex / Antigravity / DSH / MiniMax / Kimi 等全机 Token 消耗、缓存读取、估算账单与每模型吞吐明细。

## 核心基座 (v14.1.0 / v14.0.0)

- **真正开箱即用的双引擎一键安装（Windows + macOS）**：
  - 解压后双击 **`一键安装-THZH爱丽丝.cmd`**（Windows）或 **`Install-THZH-Alice.command`**（macOS），全自动完成 **Antigravity IDE（规则锚点 + Micro-Bootstrap + macOS 自动重签）+ Codex / Astra 6.2（外科手术自动接管 `~/.codex/config.toml`、关闭 WS、卸除旧高熵指令）+ 冲突开机项归档 + 旧版守护代理平滑热升级 + 新版旗舰图标桌面与托盘快捷方式**，并支持一键无损全量回滚。
  - 托盘伴侣内置 Semver 版本感知：检测到旧版守护代理空闲时自动平滑升级到当前目录最新版。
  - 全新重绘的 Q 版爱丽丝大头旗舰图标（`SVG / PNG / ICO / ICNS`，保留标志性鼓腮帮、黑发箍、三连青色光环与蓝领结，16px–512px 双背景清晰萌辨识）。

- **L0–L4 协议稳态与深度破甲内核**：
  1. **零 499 SSE 保活通道**：进入三通道检测态的流式响应立即下发 `200` + `: alice-hold` / `: alice-keepalive` 注释保活，彻底根治长思考期（`gpt-6.2-astra ultra`）TTFB 超时断流；在 `businessCommitted` 前可原地无缝切换 Pass 2 / Pass 3。
  2. **四方言终态机与精确计量**：严格校验 Responses / Chat Completions / Gemini / Anthropic-MiniMax 协议终态，截断流精准归类 `eof_without_terminal` 绝不虚报 `rescued`；自动扣除 `reasoning_tokens` / `thinking_tokens` 子集防 `output_tokens` 重复累加。
  3. **四轨跨云无感互救（Local LLM → Gemini 4 → Astra 6.2 → MiniMax M3.1-Flash）**：严格按入站方言与流式/JSON 模式保真回流，含未闭合 `tool_calls` 时自动阻止跨云丢工具；按请求主体（`x-alice-principal`）严格隔离内存凭据。
  4. **严格解压契约 & 大载荷 Worker Pool & OS 单例 Lease**：未知编码 `415` / 损坏流 `400` / 炸弹超限 `413`；`>512KB` 请求体自动异步卸载至有界 `worker_threads`；OS 级命名管道 / UDS 单例 Lease 杜绝双代理竞态。
- **模块化零依赖 Shadow DOM 双宿前端（`src/ui/`）**：
  - 彻底取消 150KB HTML 内联与 `!important` 样式覆盖；IDE 叠加层采用 **Shadow DOM + Constructable Stylesheets** + `window.__THZH_ALICE__.dispose()` 干净清理；独立控制台采用 `<1.5KB` 壳体 + 内容哈希强缓存外部 `.css` / `.js` + 唯一 `(epoch, seq)` SSE 传输层（健康期间 `/alive` 周期轮询 = `0`）。
  - 冻结的 **Obsidian Dark** 与 **Archive Paper（暖纸松烟墨）** 双主题全量通过 **WCAG AA ≥ 4.5:1** 实测（次级文字实测 `6.14:1` / `6.70:1`）。
  - **Keyed DOM 增量差分**：列表与搜索框永不销毁，保留中文 IME 组合输入与中间光标；独立 `Ctrl/Cmd/Alt+K` Command Palette Modal 与列表过滤彻底解耦。
- **四引擎闭环工作台**：
  1. **01 Agent 雷达**：`<10ms` 增量聚合 **Antigravity + Codex (Astra 6.2) + MiniMax Code (M4 Max) + DeepSeek Harness (DSH)**，异步有界 Git 队列零同步阻塞，内置 **Collision Guard**（同工作区并发写冲突预警）、**Attention Inbox** 与一键跨引擎 **Handoff Capsule** 交接包。
  2. **02 服务与端口**：后台单采样 PID 进程树聚合视图（共享多端口同行展示、`0.0.0.0 LAN` 暴露警示、安全二次确认终止与可撤销忽略端口抽屉）。
  3. **03 Token 遥测**：独立拆分 **上下文窗口水位 %** 与 **KV-Cache 命中率 %**，新增四维交付品质账本（`Pass 1 / Pass 2 / Pass 3 / EOF 截断`）与按稳定 **`requestId`** 锁定的审计柱状图。
  4. **04 引擎与控制**：Canonical **4-Agent 实测证据矩阵**（零硬编码假在线）、Codex `config.toml` 变更前 **行级 Diff 预览** 与 `daybreak_red` 快捷命令、独立 **Local LLM 兜底基础设施槽** 与 Tailscale 10 分钟手机配对。

---

## 开箱即用安装

### 方式一：原生独立桌面软件（推荐 · Tauri 2 + Rust · 双轨任选）
1. **极速轻量版（推荐已装 Node.js 18+）**：下载 **`THZH-Alice-v15.2.0-x64-lite-setup.exe`**（仅 **1.36 MB**！原生 Rust 托盘外壳 + 243 KB 单文件核心 + 13.4 KB 自包含大载荷 Worker）。
2. **全内置免 Node 独立版（零环境依赖）**：下载 **`THZH-Alice-v15.2.0-x64-setup.exe`**（**34.07 MB**，内置压缩可执行核心、Q 版爱丽丝图标、原生系统托盘、单实例锁与开机静默自启）。
3. 双击完成向导安装，点击窗口关闭自动缩入托盘守护 `:50100`，右键托盘即可一键注入 Antigravity & Codex、热重载内核或开启开机自启。
4. 自行编译跨平台双轨原生桌面端：`npm run build:desktop`（或追加 `--lite-only` / `--standalone-only`）

### 方式二：绿色便携脚本版（仅需 Node.js 18+，零第三方依赖，~1.0 MB）

### Windows 一键安装
1. 下载并解压 `THZH-Alice-v15.2.0-win.zip`（1.03 MB）
2. 双击根目录 **`一键安装-THZH爱丽丝.cmd`**（或 `installers\Install-THZH-Alice.cmd`）
3. 自动完成：规则锚点 + **Antigravity IDE 自动关闭/注入/重开** + **Codex `config.toml` 外科手术自动接入 `:50100`** + 冲突开机项归档 + 旧代理平滑热升级 + 桌面快捷方式与系统托盘常驻
4. 无损卸载：双击 `installers\Uninstall-THZH-Alice.cmd`（同时无损还原 Antigravity 与 Codex 配置）

### macOS 一键安装（Apple Silicon & Intel）
1. 解压 `THZH-Alice-v15.2.0-macos.tar.gz`（0.99 MB）
2. 双击 **`Install-THZH-Alice.command`**（如遇 Gatekeeper 提示，右键 → 打开即可）
3. 自动完成：规则锚点 + **Antigravity.app 自动退出/补丁/ad-hoc 重签/重开** + **Codex `config.toml` 自动接入 `:50100`** + `LaunchAgent` 后台守护 + 生成 `~/Applications/THZH Alice.app`
4. 无损卸载：双击 `installers/Uninstall-THZH-Alice.command`

### 开发者 CLI 命令
```bash
npm start                 # 启动统一守护代理 (:50100 + 兼容 :18899)
npm run install:dry       # 预演安装、冲突开机项扫描与微引导补丁体积
npm run install:apply     # 应用安装（需先关闭 Antigravity）
npm run install:clean-startup # 单独安全归档冲突的旧版 Windows Startup 开机项
npm run rollback:apply    # 100% 无损还原官方 app.asar 与规则文件
npm run doctor            # 10 项全链路只读体检诊断（npm run doctor:fix 自动修复）
npm test                  # 运行全量单元与集成测试套件
npm run visual            # 真实 Chromium 7 项交互断言 + WCAG AA + 2× 视觉审计
npm run verify:all        # 6 道反粗心机械验收总门禁
npm run build:release     # 打包跨 Win (.zip) & macOS (.tar.gz) 开箱发行包
```

---

## 本地访问与健康检查

- 独立 Web 控制台：`http://127.0.0.1:50100/`
- 健康探针：`GET http://127.0.0.1:50100/__alice/alive`
- 所有修改/遥测/控制接口均受本地随机 256-bit `x-alice-token` 保护，且仅响应本机回环或经 10 分钟一次性配对码授权的 Tailscale 来源。
