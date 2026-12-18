<p align="center">
  <img src="./docs/readme/hero-zh.svg" width="100%" alt="Win-Pilot v0.7.2 — 面向 AI Agent 的后台优先 Windows 电脑操控运行时，支持零抢焦 UIA、遮挡免疫 WGC 截屏与可控独立任务桌面">
</p>

<p align="center">
  <a href="./README.md">English</a> · <strong>中文</strong>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <img src="https://img.shields.io/badge/version-0.7.2-3B6EF6" alt="版本 0.7.2">
  <img src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-1C1B18" alt="支持 Windows 10/11 x64">
  <img src="https://img.shields.io/badge/node-%3E%3D22.12-15803D" alt="Node.js 22.12 或更高版本">
  <img src="https://img.shields.io/badge/license-MIT-6B675E" alt="MIT 许可证">
</p>

<!--
  演示位 — 建议 1200×675（16:9）的 GIF 或 MP4，控制在 10 MB 以内。
  值得录的一段：独立任务桌面走一轮完整交接（AI 执行 → 接管 → 交还托管），
  或者一次点击落在始终没被切到前台的那个窗口里。
  要上线时：把录屏存成 docs/readme/demo.gif，再把这段注释换成指向 ./docs/readme/demo.gif
  的居中图片标签，宽度 100%，alt 写清画面里在做什么（不要只写「演示」）。
-->

Agent 操作 Windows，不必抢走你的鼠标。**Win-Pilot** 在后台派发 UI Automation 与 Win32 输入，用 WGC 按窗截屏，上层盖了什么都截得干净，还能把整个任务搬进独立的**任务桌面**，什么时候接管、什么时候交还，由你说了算。

对外只暴露一个统一的 `win_pilot` 工具，不是数十个各自为政的工具；UIA 树只留下具名、带值、可交互的节点，把操作面的上下文压到一个工具的量级。

```powershell
npm install -g win-pilot@latest
win-pilot install --agent claude   # 可选：codex | qoder | pi | dsh | mcp | cli
```

<p align="center">
  <img src="./docs/readme/section-05-zh.svg" width="100%" alt="01 · 核心设计">
</p>

| 设计原则 | Win-Pilot 的实现方式 |
|---|---|
| **紧凑操作面** | 对外只暴露一个统一的 `win_pilot` 工具；通过 `skeleton` + `root_element_id` 按需下钻子树，`list_windows` 支持 `fields` 字段裁剪 |
| **后台优先派发** | UIA 模式操作（`invoke` / `set_value` / `toggle` / `select` / `expand`）默认后台直达，不抢前台焦点，不打断你当前的鼠标和键盘 |
| **遮挡免疫观测** | 基于 Windows Graphics Capture (WGC) 按窗口独立截屏，窗口被遮挡也能读取真实画面；回退 `PrintWindow` 时显式标注 `stale_frame` |
| **显式人机交接** | 独立任务桌面明确区分 **AI 运行 → 接管 → 交还托管**，支持远控接入 3 秒防抖自动退让与退出自动注销清理 |

<p align="center">
  <img src="./docs/readme/section-01-zh.svg" width="100%" alt="02 · 快速开始">
</p>

直接让 Windows 上的 Agent 按 [`AGENT_INSTALL.md`](https://raw.githubusercontent.com/JeremyWangCY/win-pilot/main/AGENT_INSTALL.md) 自动安装验证，或手动执行：

```powershell
npm install -g win-pilot@latest
win-pilot install --agent codex   # 可选：claude | qoder | pi | dsh | mcp | cli
win-pilot doctor --probe          # 预期版本 0.7.2、平台 win32、全部必要检查 ok
```

```json
{ "mcpServers": { "win-pilot": { "command": "win-pilot", "args": ["mcp"] } } }
```

**已适配**：Claude Code · Codex · Qoder · Pi · DeepSeek Harness（DSH）· 任意 stdio MCP 客户端 · JSON CLI · Agent Plugin。

<p align="center">
  <img src="./docs/readme/section-02-zh.svg" width="100%" alt="03 · 三通道架构">
</p>

<p align="center">
  <img src="./docs/readme/architecture-zh.svg" width="100%" alt="Win-Pilot 深模块架构图：DeepSeek Harness、插件/MCP 与 CLI 接入层共用同一个 Win-Pilot 运行时，统一调度当前桌面、独立任务桌面与隔离浏览器">
</p>

- **当前桌面（默认）**：零抢焦 UIA、Win32 合成输入与遮挡免疫 WGC 按窗截屏（回退 `PrintWindow` 时自动标记 `stale_frame`）。
- **独立任务桌面（按需开启）**：Windows 子会话隔离运行（`win-pilot config set desktopEnvironment task`），连接失败绝不静默回落主桌面。
- **隔离浏览器（默认关闭）**：通过本机回环 CDP 操控自有 Edge（`browserControl: true`），支持 DOM 遮挡检测（`covered_by`）、原生弹窗与同源 frame。

> **浏览器任务推荐搭配 [ego-browser（ego lite）](https://lite.ego.app/)** — 专为人类与 AI 协作设计的浏览器，支持复用已登录上下文与人机无缝接管；Win-Pilot 默认关闭自带浏览器通道，专注 Windows 桌面控制、互不冲突。

<p align="center">
  <img src="./docs/readme/section-03-zh.svg" width="100%" alt="04 · 独立任务桌面与远控退让">
</p>

<p align="center">
  <img src="./docs/readme/task-desktop-lifecycle-zh.svg" width="100%" alt="独立任务桌面控制模型：AI 执行中只可查看，点击接管确认暂停后才解锁输入且无空闲自动交还，交还托管是唯一交回路径，看门狗负责远控约 1 秒自动让出与 5 分钟空闲回收">
</p>

- **显式接管与交还托管**：432×300 Warm Studio 无标题栏小窗在紧凑与放大态均默认只可查看，点击**接管**并确认执行工具暂停后才解锁键鼠输入。
- **无 10 秒自动交还**：**交还托管**是交回控制的唯一路径（按住按键或鼠标按钮时会阻止交还）；`hand_off` 暂停并等待**接管**，`wait_for_control` 等待**交还托管**。
- **约 1 秒远控让出与 5 分钟空闲回收**：`SessionWatchdog` 每秒检测远控接入并干净注销（`remote_yield` → `idle`，`WIN_PILOT_DISABLE_REMOTE_WATCHDOG=1` 可关闭）；空闲 300 秒自动触发 `idle_closed`（`WIN_PILOT_TASK_DESKTOP_IDLE_SEC`）。
- **只读启发式边界**：Windows 无法对其他程序隐藏子会话，防护依赖只读启发式（`remoteControlPolicy`：`fallback` 或 `refuse`），绝不断开远控连接。详见 [docs/task-desktop.md](./docs/task-desktop.md) 与 [docs/desktop-control-contract.md](./docs/desktop-control-contract.md)。

<p align="center">
  <img src="./docs/readme/section-04-zh.svg" width="100%" alt="05 · 语义树与 Token 减负">
</p>

<p align="center">
  <img src="./docs/readme/uia-tree-zh.svg" width="100%" alt="语义 UIA 视觉证明：跳过 Chromium 匿名包装节点（wrappers_skipped）、标注 available_actions（set_value、expand、invoke），并支持 skeleton 到 root_element_id 渐进式子树下钻">
</p>

| 能力 | 具体行为 |
|---|---|
| **`available_actions` + 零抢焦** | 元素直接标注可执行动作（`invoke`、`set_value`、`expand`、`toggle`、`select`、`scroll`），`perform_secondary_action` 默认 `dispatch: "background"` |
| **Chromium 匿名容器降噪** | `Chrome_WidgetWin_1` 窗口自动跳过匿名包装节点并上报 `wrappers_skipped`，保留具名、带 ID、含值与可交互容器 |
| **`skeleton` → `root_element_id`** | 先用 `skeleton: true` 获取限深骨架总览，再传 `root_element_id` 精准遍历目标子树，显著压缩上下文 Token |
| **稳定 `element_id` + 300s TTL** | `uia:<pid>:<runtimeId>` 可直接续作 `click` / `set_value` / `perform_secondary_action`，支持 300 秒 TTL 与批内 `use_last_snapshot` 绑定 |

---

<details>
<summary><strong>CLI 命令与动作协议参考</strong></summary>

```powershell
win-pilot request --payload '{"action":"get_window_state","hwnd":12345,"skeleton":true}' --json
win-pilot session   # 常驻逐行 JSON 运行时；发送 {"id":"done","action":"session_close"} 释放退出
```

- **发现与观察**：`list_apps`、`list_windows`、`get_app_identity`、`get_window_state`、`elements`、`get_window`、`screenshot`
- **UIA、指针与键盘**：`perform_secondary_action`、`click`、`double_click`、`mouse_move`、`drag`、`scroll`、`type_text`、`press_key`、`hold_key`、`set_value`、`paste`（`text` | `html` | `md`）
- **窗口、桌面与控制**：`launch_app`、`activate_window`、`minimize_window`、`close_window`、`task_desktop`、`hand_off`、`wait_for_control`、`wait`、`actions`、`stop`、`resume`
- **浏览器（需 `browserControl: true`）**：`browser_state`、`browser_observe`、`browser_open`、`browser_frames`、`browser_claim_tab`、`browser_finalize`、`browser_click*`、`browser_type`、`browser_select`、`browser_dialog`、`browser_filechooser`、`browser_upload`、`browser_screenshot`

完整参数与默认值以实时 MCP `tools/list` Schema 为准。

</details>

<details>
<summary><strong>配置项与环境变量</strong></summary>

七项偏好统一存于 `~/.win-pilot/config.json`（可用 `WIN_PILOT_CONFIG` 覆盖），下次操作自动热更新，无需重启 MCP。**DSH 0.2.0-rc.2+** 可在 **设置 → Win-Pilot** 直接调整。

```powershell
win-pilot config                              # 查看全部设置与生效来源
win-pilot config set desktopEnvironment task  # current（默认） | task
win-pilot config set browserControl true      # false（默认） | true
win-pilot config reset                        # 恢复全部默认
```

偏好项：`overlay`（`true`）、`statusPill`（`true`）、`browserHeadlessDefault`（`false`）、`browserControl`（`false`）、`ignoreUserInput`（`false`）、`desktopEnvironment`（`current`）、`remoteControlPolicy`（`fallback` | `refuse`）。环境变量：`WIN_PILOT_DISABLE_REMOTE_WATCHDOG=1`、`WIN_PILOT_TASK_DESKTOP_IDLE_SEC`（默认 `300`，`0` 关闭）。

</details>

<details>
<summary><strong>环境要求、安全隐私与故障排查</strong></summary>

- **环境要求**：Windows 10/11 x64 · Node.js 22.12+ · PowerShell 5.1 · 可选 .NET 8 Runtime（WGC） · .NET 8 Windows Desktop Runtime（独立任务桌面，可用 `win-pilot desktop --preview` 预览窗体）。
- **安全与隐私**：仅以当前用户权限运行；零遥测、不上传截图；状态条绝不展示键入文字与剪贴板内容；本机登录记住凭据仅存于当前用户 DPAPI / 凭据管理器。
- **沙箱 Agent**：由宿主常驻 supervisor 启动 `win-pilot mcp`，或使用单次 `win-pilot request`。
- **孤儿会话恢复**：若异常崩溃后出现 `task_desktop_orphan_session` 或 `task_desktop_cleanup_unconfirmed`，先注销所报子会话（如 `logoff 6`），再调用 `task_desktop`（`task_desktop_command: "restart"`）。
- **常见错误**：找不到 `win_pilot` → 重载 MCP；`browser_control_disabled` → 开启 `browserControl`；令牌过期 → 重新观察或传稳定 `element_id`；自检失败 → 查看 `win-pilot doctor --probe --json`；兼容诊断日志见 `%TEMP%\win-pilot-diag.log`。

</details>

<details>
<summary><strong>历史版本演进（v0.3.0 – v0.7.2）</strong></summary>

- **v0.7.2**：在 Rust 原生辅助进程（`win-pilot-helper.exe --server`）内直接接入 `WH_KEYBOARD_LL` 双击 `Esc` 硬件急停并打通跨引擎会话锁存；清除 `native/helper/observation.ps1` 多余 UTF-8 BOM；加固 `browser_ready` 后置条件，避免未提交导航的初始空白帧（`frame_url: ""` / `"about:blank"`）被误判为已就绪。
- **v0.7.1**：修复独立任务桌面首次使用 `open -> login` 回退复用了已取消 startup 的 host 导致 `task_desktop_closed` 的问题（#10，回退前先确认释放旧 host 并保留孤儿会话保护，同时对首次无凭据 RDP 2055 区分返回 `task_desktop_login_required`）；Rust 原生辅助进程补齐语义 UIA 增量 diff（稳定稀疏索引、`full`/`delta`/`no_change` 与超限自动回退）并扩大 `get_window_state(screenshot:false)` 及高频键鼠快路径覆盖；分离 `has_unreadable_elements` 与 `truncated` 标记；新增双击 `Esc` 硬件急停与跨引擎会话锁存、`--parent-pid` 防僵尸守护与 `request_budget_ms` 超时预算透传。
- **v0.7.0**：工具名从 `computer` 正式更名为 `win_pilot`；引入 Rust 原生辅助进程（`win-pilot-helper.exe`），将窗口/显示器枚举、光标、剪贴板与输入快路径压至毫秒级；`#32770` 保存/打开框深度 10 遍历与 Shell 树/列表剪枝直达文件名 `Edit`（支持 `set_value`）；WGC `ResetDevice()` 异常自愈；Rust `WIN_PILOT_SELF_TAG` 对齐与独立桌面防 `observation_required` 门闩卡死；`batch` 顶层错误透出；远控 3 秒防抖；悬浮窗与顶部药丸统一暖白配色、原生 Win32 跟手拖动、独立桌面无顶部药丸（动作内嵌悬浮窗标题栏）及 38px 折叠防 RDP 最小化断连；补齐 `*`/`+`/`-`/`/` 键名别名与 600+ 属性回归测试。
- **v0.6.11**：观测节点直接标注 `available_actions`、Chromium/Electron 匿名空壳容器折叠（`wrappers_skipped`）、`skeleton` + `root_element_id` 子树下钻、统一 `npm run verify` 门禁与双语 README 重制。
- **v0.6.10**：独立任务桌面约 1 秒远控自动让出（`SessionWatchdog`）、5 分钟空闲自动回收、`SessionProbe` 空协议防护与干净重置 `idle`。
- **v0.6.9**：零抢焦 `perform_secondary_action`、`available_actions` 与 Chromium 包装跳过、`skeleton` / `root_element_id`、稳定 `element_id`、300s TTL 与 `stale_frame` 标记。
- **v0.6.6 – v0.6.8**：显式**接管** / **交还托管**契约、`hand_off` / `wait_for_control`、显式 `close` 与任务栏最小化、Warm Studio 窗体。
- **v0.6.0 – v0.6.4**：跨宿主 `~/.win-pilot/config.json`、`browserControl` 默认关闭、Antigravity `plugin.json`、DOM 遮挡与原生弹窗、步骤条状态栏、注销后缩放恢复。
- **v0.3.0 – v0.5.0**：任务桌面主屏 DPI 缩放、远控防护（`fallback`/`refuse`）、会话 `stop`/`resume`、富文本 `paste`、浏览器 frame/认领/文件选择器。

</details>

**许可证**：[MIT](./LICENSE) · **本地开发**：`npm run build:wgc && npm run build:desktop && npm test`
