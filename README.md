<p align="center">
  <img src="./docs/readme/hero-en.svg" width="100%" alt="Win-Pilot v0.7.2 — Background-first Windows computer-use runtime for AI agents with zero-foreground UIA, occlusion-immune WGC capture, and an optional Task Desktop">
</p>

<p align="center">
  <strong>English</strong> · <a href="./README.zh.md">中文</a>
  &nbsp;&nbsp;|&nbsp;&nbsp;
  <img src="https://img.shields.io/badge/version-0.7.2-3B6EF6" alt="Version 0.7.2">
  <img src="https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-1C1B18" alt="Platform Windows 10/11 x64">
  <img src="https://img.shields.io/badge/node-%3E%3D22.12-15803D" alt="Node.js 22.12 or newer">
  <img src="https://img.shields.io/badge/license-MIT-6B675E" alt="MIT License">
</p>

<!--
  Demo slot — 1200×675 (16:9) GIF or MP4, keep it under 10 MB.
  Worth recording: one Task Desktop round trip (AI works → Take over → Hand back),
  or a click landing in a window that never came to the front.
  To publish: save the recording as docs/readme/demo.gif, then replace this comment with a
  centred image tag pointing at ./docs/readme/demo.gif — width="100%", and alt text naming
  the action being shown (not "demo").
-->

Your agent can drive Windows without stealing your mouse. **Win-Pilot** dispatches UI Automation and Win32 input in the background, captures windows through WGC so nothing stacked on top can spoil the frame, and can move the whole job into an isolated **Task Desktop** that you take over and hand back on your own terms.

One unified `win_pilot` tool instead of dozens of separate ones, and a UIA tree pruned to the nodes that are named, valued, or actionable — so the action surface costs one tool's worth of context.

```powershell
npm install -g win-pilot@latest
win-pilot install --agent claude   # or: codex | qoder | pi | dsh | mcp | cli
```

<p align="center">
  <img src="./docs/readme/section-05-en.svg" width="100%" alt="01 · Design Principles">
</p>

| Principle | How Win-Pilot implements it |
|---|---|
| **Compact action surface** | One unified `win_pilot` tool; `skeleton` + `root_element_id` drill into only the UIA subtree needed for the current step, and `list_windows` supports `fields` projection |
| **Background-first execution** | UIA pattern dispatch (`invoke`, `set_value`, `toggle`, `select`, `expand`) runs without stealing foreground focus, keeping your cursor and keyboard undisturbed |
| **Occlusion-immune observation** | Per-window Windows Graphics Capture (WGC) reads covered windows directly; any `PrintWindow` fallback is explicitly tagged with `stale_frame` |
| **Explicit human hand-off** | Isolated Task Desktop models **AI view-only → Take over → Hand back** explicitly, with 3-second remote-control auto-yield and clean `logoff` teardown |

<p align="center">
  <img src="./docs/readme/section-01-en.svg" width="100%" alt="02 · Quick Start">
</p>

Ask your Windows agent to install and verify via [`AGENT_INSTALL.md`](https://raw.githubusercontent.com/JeremyWangCY/win-pilot/main/AGENT_INSTALL.md), or install manually:

```powershell
npm install -g win-pilot@latest
win-pilot install --agent codex   # or: claude | qoder | pi | dsh | mcp | cli
win-pilot doctor --probe          # expects version 0.7.2, win32, all required checks ok
```

```json
{ "mcpServers": { "win-pilot": { "command": "win-pilot", "args": ["mcp"] } } }
```

**Compatible with**: Claude Code · Codex · Qoder · Pi · DeepSeek Harness (DSH) · any stdio MCP client · JSON CLI · Agent Plugins.

<p align="center">
  <img src="./docs/readme/section-02-en.svg" width="100%" alt="03 · Architecture">
</p>

<p align="center">
  <img src="./docs/readme/architecture-en.svg" width="100%" alt="Win-Pilot deep-module architecture: DeepSeek Harness, Plugin/MCP, and CLI adapters share one Win-Pilot runtime routing to Current Desktop, Task Desktop, or Isolated Browser">
</p>

- **Current Desktop (default)**: Zero-foreground UIA, Win32 input, and occlusion-immune WGC window capture (`stale_frame` flagged on `PrintWindow` fallback).
- **Task Desktop (opt-in)**: Isolated Windows child session (`win-pilot config set desktopEnvironment task`) — never silently falls back to your main desktop on failure.
- **Isolated Browser (opt-in, off by default)**: Loopback CDP on Win-Pilot-owned Edge (`browserControl: true`), with DOM occlusion (`covered_by`), native dialogs, and same-origin frames.

> **Browser tasks? Pair with [ego-browser (ego lite)](https://lite.ego.app/)** — a Chromium browser built for human-agent collaboration with logged-in context and seamless hand-off. Win-Pilot keeps its own browser channel off by default so it stays out of the way.

<p align="center">
  <img src="./docs/readme/section-03-en.svg" width="100%" alt="04 · Task Desktop & Remote Yield">
</p>

<p align="center">
  <img src="./docs/readme/task-desktop-lifecycle-en.svg" width="100%" alt="Task Desktop control model: AI Active stays view-only, Take over pauses AI and unlocks input with no auto-return timer, Hand back is the only return path, and Watchdog handles ~1s remote auto-yield and 5m idle reclaim">
</p>

- **Explicit Take over / Hand back**: The 432×300 Warm Studio frameless window stays view-only in both compact and expanded sizes until you click **Take over** (pauses worker before unlocking input).
- **No 10s auto-return**: **Hand back** is the only return path (blocked while any key or mouse button is held); `hand_off` pauses and awaits **Take over**, `wait_for_control` awaits **Hand back**.
- **~1s remote auto-yield & 5m idle reclaim**: `SessionWatchdog` polls every 1s and logs off cleanly on remote attachment (`remote_yield` → `idle`, disable via `WIN_PILOT_DISABLE_REMOTE_WATCHDOG=1`); 300s idle triggers `idle_closed` (`WIN_PILOT_TASK_DESKTOP_IDLE_SEC`).
- **Read-only heuristic limits**: Windows cannot hide a child session from other apps; the guard uses a read-only heuristic (`remoteControlPolicy`: `fallback` or `refuse`) and never disconnects viewers. See [docs/task-desktop.md](./docs/task-desktop.md) and [docs/desktop-control-contract.md](./docs/desktop-control-contract.md).

<p align="center">
  <img src="./docs/readme/section-04-en.svg" width="100%" alt="05 · Semantic UIA & Token Efficiency">
</p>

<p align="center">
  <img src="./docs/readme/uia-tree-en.svg" width="100%" alt="Semantic UIA visual proof: Chromium wrapper skipping (wrappers_skipped), available_actions badges (set_value, expand, invoke), and skeleton to root_element_id subtree drill-down">
</p>

| Capability | Behavior |
|---|---|
| **`available_actions` + zero-FG** | Every element advertises supported actions (`invoke`, `set_value`, `expand`, `toggle`, `select`, `scroll`); `perform_secondary_action` runs with `dispatch: "background"` |
| **Chromium wrapper skip** | `Chrome_WidgetWin_1` windows drop anonymous wrapper nodes and report `wrappers_skipped`, preserving named, ID-bearing, valued, and actionable containers |
| **`skeleton` → `root_element_id`** | Call `get_window_state` / `elements` with `skeleton: true` for a depth-capped map, then pass `root_element_id` to walk only the target subtree |
| **Stable `element_id` + 300s TTL** | Reuse `uia:<pid>:<runtimeId>` directly across `click`, `set_value`, and `perform_secondary_action`, with 300s TTL and in-batch `use_last_snapshot` binding |

---

<details>
<summary><strong>CLI & Actions Reference</strong></summary>

```powershell
win-pilot request --payload '{"action":"get_window_state","hwnd":12345,"skeleton":true}' --json
win-pilot session   # persistent JSON-Lines runtime; send {"id":"done","action":"session_close"} to exit
```

- **Discovery & Observation**: `list_apps`, `list_windows`, `get_app_identity`, `get_window_state`, `elements`, `get_window`, `screenshot`
- **UIA, Pointer & Keyboard**: `perform_secondary_action`, `click`, `double_click`, `mouse_move`, `drag`, `scroll`, `type_text`, `press_key`, `hold_key`, `set_value`, `paste` (`text` | `html` | `md`)
- **Windows, Desktop & Control**: `launch_app`, `activate_window`, `minimize_window`, `close_window`, `task_desktop`, `hand_off`, `wait_for_control`, `wait`, `actions`, `stop`, `resume`
- **Browser (when `browserControl: true`)**: `browser_state`, `browser_observe`, `browser_open`, `browser_frames`, `browser_claim_tab`, `browser_finalize`, `browser_click*`, `browser_type`, `browser_select`, `browser_dialog`, `browser_filechooser`, `browser_upload`, `browser_screenshot`

Live MCP `tools/list` is authoritative for full parameter schemas.

</details>

<details>
<summary><strong>Configuration & Environment</strong></summary>

All seven preferences live in `~/.win-pilot/config.json` (override via `WIN_PILOT_CONFIG`) and hot-reload on the next action—no MCP restart required. In **DSH 0.2.0-rc.2+**, use **Settings → Win-Pilot**.

```powershell
win-pilot config                              # inspect settings & active sources
win-pilot config set desktopEnvironment task  # current (default) | task
win-pilot config set browserControl true      # false (default) | true
win-pilot config reset                        # restore defaults
```

Preferences: `overlay` (`true`), `statusPill` (`true`), `browserHeadlessDefault` (`false`), `browserControl` (`false`), `ignoreUserInput` (`false`), `desktopEnvironment` (`current`), `remoteControlPolicy` (`fallback` | `refuse`). Env overrides: `WIN_PILOT_DISABLE_REMOTE_WATCHDOG=1`, `WIN_PILOT_TASK_DESKTOP_IDLE_SEC` (default `300`, `0` disables).

</details>

<details>
<summary><strong>Requirements, Security & Troubleshooting</strong></summary>

- **Requirements**: Windows 10/11 x64 · Node.js 22.12+ · PowerShell 5.1 · Optional .NET 8 Runtime (WGC) · .NET 8 Windows Desktop Runtime (Task Desktop, `win-pilot desktop --preview`).
- **Privacy**: Local user permissions only; zero telemetry; screenshots never uploaded; typed text and clipboard contents never shown in the status pill; remembered child-session sign-in stays in local DPAPI / Credential Manager.
- **Sandboxed agents**: Run `win-pilot mcp` under the host's persistent supervisor, or use one-shot `win-pilot request`.
- **Orphan recovery**: If `task_desktop_orphan_session` or `task_desktop_cleanup_unconfirmed` occurs after a crash, log off the reported child session (e.g. `logoff 6`) and run `task_desktop` with `task_desktop_command: "restart"`.
- **Common errors**: `win_pilot` missing → reload MCP; `browser_control_disabled` → set `browserControl true`; stale token → re-observe or pass stable `element_id`; doctor fails → inspect `win-pilot doctor --probe --json`; compat logs at `%TEMP%\win-pilot-diag.log`.

</details>

<details>
<summary><strong>Release History (v0.3.0 – v0.7.2)</strong></summary>

- **v0.7.2**: Added native `WH_KEYBOARD_LL` double-tap `Escape` hardware emergency stop directly inside the Rust helper daemon (`win-pilot-helper.exe --server`) with cross-engine session latch; stripped stray UTF-8 BOM from `native/helper/observation.ps1`; hardened `browser_ready` postcondition to ignore uncommitted initial blank frames (`frame_url: ""` / `"about:blank"`).
- **v0.7.1**: Fixed Task Desktop first-time `open -> login` fallback (#10) by cleanly closing and replacing a startup-cancelled host before spawning interactive sign-in (with orphan-session protection and explicit `task_desktop_login_required` error for RDP reason 2055 without saved credentials); Rust native helper semantic UIA diffing (`full`/`delta`/`no_change` + stable sparse indexes + `diff_too_large` auto-fallback) and expanded fast-path routing for `get_window_state(screenshot:false)` and `press_key`/`type_text`/`scroll`; `has_unreadable_elements` / `truncated` UIA separation; double-tap `Escape` hardware `emergency_stop` with cross-engine session latch; `--parent-pid` watchdog on Rust helper and WGC server; `request_budget_ms` timeout propagation.
- **v0.7.0**: Renamed MCP/host tool from `computer` to `win_pilot`; Rust native helper (`win-pilot-helper.exe`) for sub-millisecond window, display, cursor, clipboard, and input fast paths; `#32770` Save/Open common dialog depth-10 traversal with Shell Tree/List pruning exposing File Name `Edit` (`set_value`); WGC `ResetDevice()` self-healing; Rust `WIN_PILOT_SELF_TAG` parity & Task Desktop `ignore_user_input` anti-wedge; `batch` top-level error reporting; 3s `remote_yield` watchdog debounce; unified warm-studio UI with native Win32 caption drag, inline floating-window action status, 38px header collapse (preventing RDP minimize input detach), and main-desktop-only compact status pill; arithmetic key aliases (`*`/`+`/`-`/`/`); 600+ property-based regression tests.
- **v0.6.11**: `available_actions` on every observed element, Chromium/Electron anonymous wrapper skipping (`wrappers_skipped`), `skeleton` + `root_element_id` subtree drill-down, unified `npm run verify` CI gate, redesigned bilingual README.
- **v0.6.10**: ~1s Task Desktop remote auto-yield (`SessionWatchdog`), 5m idle auto-reclaim, `SessionProbe` null-protocol guard, clean `idle` reset.
- **v0.6.9**: Zero-foreground `perform_secondary_action`, `available_actions` + Chromium wrapper pruning, `skeleton` / `root_element_id`, stable `element_id`, 300s TTL, `stale_frame` marking.
- **v0.6.6 – v0.6.8**: Explicit **Take over** / **Hand back** contract, `hand_off` / `wait_for_control`, explicit `close` + taskbar minimize, Warm Studio window.
- **v0.6.0 – v0.6.4**: Cross-agent `~/.win-pilot/config.json`, `browserControl` off by default, Antigravity `plugin.json`, DOM occlusion & JS dialogs, step-log status pill, display-scale restoration.
- **v0.3.0 – v0.5.0**: Task Desktop DPI scaling, remote guard (`fallback`/`refuse`), session `stop`/`resume`, rich `paste`, browser frames/claims/filechooser.

</details>

**License**: [MIT](./LICENSE) · **Dev**: `npm run build:wgc && npm run build:desktop && npm test`
