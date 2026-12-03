<p align="center">
  <img src="./docs/images/social-preview.png" alt="Win-Pilot — Windows computer use for DeepSeek Harness" width="820">
</p>

# win-pilot

English | [中文](./README.zh.md)

![License](https://img.shields.io/badge/license-MIT-blue) ![Platform](https://img.shields.io/badge/platform-Windows-0078D4) ![Node](https://img.shields.io/badge/node-%3E%3D22.12-339933)

Win-Pilot provides Windows computer use with DeepSeek Harness as its primary integration. Its `computer` tool operates in the current desktop or an optional separate Windows task session, with a compact visible window for pause and manual takeover. Plugin, MCP, CLI and native integrations share the same runtime.

## Features

| Feature | Concrete behavior |
|---|---|
| Agent Plugin package | `.codex-plugin/plugin.json` bundles the MCP server and operating skill |
| Native Windows control | UI Automation, Win32 input/window management, and window-scoped screenshots |
| Background-first actions | Supported capture and input paths avoid unnecessary focus stealing |
| Isolated browser control | Launches Edge sessions and controls them through CDP-bound targets and tokens |
| Recoverable protocol | Stable `ok`, `outcome`, `error_code`, post-action observations, and unknown-outcome handling |
| Universal fallbacks | Local stdio MCP for tool-aware agents; JSON CLI plus skill for shell-capable agents |
| Schema portability | Tool schema is validated for OpenAI- and Gemini-family consumers |
| DSH provider lifecycle | Requires DSH 0.2.0-rc.2+ for Config forms; claims the exclusive `computerUse` provider slot |
| Optional task desktop | Windows child session with a compact 432×300 frameless window. Both sizes stay view-only until Take over; Hand back is the only return |

## Requirements

- Windows 10/11 x64
- Node.js 22.12 or newer
- Windows PowerShell 5.1
- Optional .NET 8 runtime for WGC capture
- .NET 8 Windows Desktop Runtime for the optional task desktop
- An Agent Plugin host, stdio MCP client, or shell-capable agent

## Quick Start

### Install with your Agent (recommended)

Send this single instruction to an agent on the Windows machine:

```text
Install and verify Win-Pilot by following https://raw.githubusercontent.com/JeremyWangCY/win-pilot/main/AGENT_INSTALL.md
```

The agent will prefer the complete plugin, then fall back to MCP or CLI only when its host lacks plugin support.

### Manual installation

Plugin-capable hosts can install `JeremyWangCY/win-pilot`. The package contains both `.mcp.json` and `skills/win-pilot`.

For other hosts:

```powershell
npm install -g win-pilot@latest
win-pilot doctor --probe
```

Register this local MCP server through the host's normal plugin/tool settings:

```json
{
  "mcpServers": {
    "win-pilot": { "command": "win-pilot", "args": ["mcp"] }
  }
}
```

Convenience installers are provided for known hosts, while generic modes remain available for every other agent:

```powershell
win-pilot install --agent codex
win-pilot install --agent claude
win-pilot install --agent qoder
win-pilot install --agent pi
win-pilot install --agent dsh
win-pilot install --agent mcp
win-pilot install --agent cli
```

Verify with:

```powershell
win-pilot --version
win-pilot status --json
win-pilot doctor --probe --json
```

Expected for this release: version `0.6.10`, platform `win32`, and every required doctor check marked `ok`. Doctor checks installed prerequisites; a successful connection is required to verify a task session.

### Settings

All seven preferences work across **every agent** (Claude Code, Codex, Qoder, Pi, standalone CLI/MCP, and DeepSeek Harness).

- **CLI / MCP / other agents**: settings are stored in `~/.win-pilot/config.json` (override the path with `WIN_PILOT_CONFIG`) and hot-reloaded on the next computer operation without restarting the MCP server or session:

```powershell
win-pilot config                          # show all settings and sources
win-pilot config set browserControl true  # enable Win-Pilot browser control
win-pilot config set desktopEnvironment task
win-pilot config unset browserControl     # restore one setting to default
win-pilot config reset                    # restore all settings to defaults
win-pilot config path                     # show the active config file path
```

- **DeepSeek Harness (0.2.0-rc.2 or later)**: open **Settings → Win-Pilot** or the plugin detail page. The host projects the plugin's `Config` and takes precedence while running inside DSH.

| Preference | Default | Effect |
|---|---|---|
| `overlay` | `true` | Show the operation cursor |
| `statusPill` | `true` | Show the running status pill |
| `browserHeadlessDefault` | `false` | Run browsers without a visible window |
| `browserControl` | `false` | Let the AI drive Win-Pilot-owned browsers; off by default because many agents ship their own browser control |
| `ignoreUserInput` | `false` | Keep acting while you use the mouse or keyboard instead of stopping to re-observe |
| `desktopEnvironment` | `current` | Where computer actions run: this desktop or the separate task window |
| `remoteControlPolicy` | `fallback` | When remote control is attached: run on the current desktop instead, or stop and report |

`browserControl` defaults to `false`. While off, every `browser_*` action and every browser `when` / `expect` precondition or postcondition is refused before dispatch with `outcome: not_executed` and `error_code: browser_control_disabled`; a `launch_app` with `headless: true` (which exists only to feed that channel) is refused too. Desktop actions keep working, and enabling or disabling it takes effect on the next computer operation without a restart.

`desktopEnvironment` defaults to `current`; `task` selects the separate task window. Save the setting to switch on the next computer operation. Win-Pilot cancels and cleans up the old control session before changing desktops, releases old browser claims, and requires a fresh window list or desktop screenshot before input. Old targets cannot carry over; failed cleanup blocks the switch. With the option off, model schemas, runtime skills and diagnostics do not advertise the task-desktop option. With it on, native actions, observations, clipboard and recovery stay in that task desktop; failure never redirects work to the main desktop. Browser actions require a browser launched by the same task.

The light, frameless window defaults to 432×300. A coloured dot shows its state, and the toolbar contains expand/restore, pin, close, and Take over / Hand back. Both sizes are view-only until you click Take over. That click is the only way input is delivered: it asks the worker to pause, and pointer or keyboard input is delivered only after that pause is confirmed. Hand back is the only way control returns to the AI. There is no idle timer and no automatic hand-back after 10 seconds. A held key or mouse button blocks Hand back from completing until it is released. `hand_off` expands the window, pauses the worker, and waits for Take over; it does not unlock input by itself. Right-click the toolbar for local sign-in settings. Complete Windows feature setup and local sign-in once; optionally remember credentials using the current Windows user's DPAPI and Credential Manager. Passwords stay in the local dialog. The Windows login view stays view-only until the same Take over button. This mode requires .NET 8 Windows Desktop Runtime and working Windows child-session support. A Windows user change, credential change or system policy may require setup again; it is not a virtual machine.

Windows exposes no API that hides a child session from other programs. `lib/remote-session-guard.js` is a read-only heuristic. It refuses open and login when the probe fails, when an active non-child session has a non-zero `WTSClientProtocolType`, or when a profiled streamer is carrying media. For UU GameViewerServer that means at least two UDP endpoints or any TCP port other than 443. An idle UU process and the GameViewer tray client are not treated as viewers. An unprofiled product outside the child session is not blocked merely because it is installed; an unprofiled process listed inside the child session counts as attached. The task desktop's own loopback RDP is not an external viewer. If a viewer attaches after the desktop is already open, the next action calls `inspectExposure()`: `remoteControlPolicy: fallback` (the default) runs that action on the current desktop and reports `remote_control_fallback`; `refuse` returns `task_desktop_remote_in_use` and runs nothing. Neither choice disconnects the viewer or proves the child session was unseen. Closing the task desktop still restores any main-desktop display scale a remote-control product changes during logoff.

A task desktop can outlive the process that opened it. If that process dies without confirming shutdown, the Windows child session stays behind and blocks every later attempt, which used to surface as a permanent `task_desktop_unavailable`. The failure now names what happened: `task_desktop_cleanup_unconfirmed` or `task_desktop_orphan_session` together with the child session id and a `how_to_recover` step, and `task_desktop` (`task_desktop_command: "status"` or `"restart"`) inspects and rebuilds it without replaying input. When an orphan is reported, end that session (for example `logoff 6`) and call `restart` again; no new desktop can start while it exists.

The settings card is one compact panel: five switches and two icon segmented controls, with a per-field reset for overridden values. Its footer shows the running version on the left and unsaved changes with discard and save on the right; Ctrl+S saves and Esc discards. When a new managed release is installed, use Safely reload to wait for active operations, release control and load that release. An in-place update or an older running plugin may require restarting DeepSeek Harness. See [task desktop](./docs/task-desktop.md) for behavior and verification limits.

Use `win-pilot desktop --preview` to view the native window without creating a session or running computer actions. `win-pilot desktop` is the normal connection entry and respects the connection hold. Source builds use `npm run build:desktop`; checks without Windows sessions use `npm run test:desktop`.

Numeric limits and input policy use internal defaults; old settings cannot change them. Required Windows/Meta system keys stay enabled internally. Background input, lock checks, user-interruption cancellation, focus yielding and window text reads follow this project's own [desktop control contract](docs/desktop-control-contract.md). CLI/MCP installs without a harness use the built-in defaults.

### Updating

Finish active UI tasks, update the runtime, and restart or reload the host's plugin/MCP process:

```powershell
npm install -g win-pilot@latest
win-pilot doctor --probe
```

DSH profiles must be restarted separately. Re-run `win-pilot install` when you want its managed skill copy refreshed; user-maintained custom skills are not updated in the background.

### Sandboxed agents

When a sandbox reaps children after every command, configure `win-pilot mcp` in the host's persistent plugin or MCP supervisor. Do not detach a process from an ephemeral command. Shell-only agents can use one-shot `win-pilot request` calls.

## Usage

Version 0.6.6 makes task-desktop takeover explicit. Expanding the window no longer takes control, and control does not return after 10 idle seconds. Click Take over to pause the worker and unlock input; click Hand back to return it. A held key or button blocks that return. `hand_off` pauses and waits for Take over, and `wait_for_control` waits until Hand back. The remote-session check remains a heuristic and does not promise the child session is invisible.

Version 0.6.4 brings all seven DSH preferences to every agent via `~/.win-pilot/config.json` (`WIN_PILOT_CONFIG`) and `win-pilot config` with live hot-reload (DSH edits also mirror automatically), turns `browserControl` off by default so it does not compete with host-native browser tools, adds native Antigravity plugin manifests (`plugin.json` + `mcp_config.json`), unifies the settings card theme styling, and fixes real-world desktop/browser edge cases (non-blocking native JS dialogs on `browser_click`/`browser_dialog`, occlusion checks before DOM click, `active_popup` modal dialog hints, cached PowerShell helper DLLs, initial `tab_id` on headless `launch_app` with `url`, and non-interactive `open`-first task desktop startup).

Version 0.6.3 makes the browser channel report what a click can actually reach: invisible and covered controls are marked or refused instead of silently clicking through, keys cover the full named set, native dialogs are reported instead of stalling the page, and hover/select/screenshot are available. It also gives the virtual desktop a recoverable lifecycle: a dead or orphaned task desktop reports `task_desktop_closed`, `task_desktop_host_lost`, `task_desktop_cleanup_unconfirmed` or `task_desktop_orphan_session` with a recovery step, and `task_desktop` (`status` / `restart`) rebuilds it without replaying input.

Version 0.6.2 adds a `browserControl` setting (on by default) in the same one-screen settings panel as the other switches. When it is off, browser actions and browser pre/postconditions are refused before dispatch with `error_code: browser_control_disabled`, and headless launches are refused; desktop actions are unaffected. The change takes effect on the next computer operation without a restart.

Version 0.6.1 turns the status pill into a step log: the newest five actions are listed with a running, done or failed mark and their duration, older steps fade instead of vanishing, and the card stays up for 20 seconds between actions so it no longer blinks out while the model is thinking. Typed text and clipboard contents are never shown. When several sessions overlap, the controls follow the one that is still acting. A new `ignoreUserInput` setting (off by default) lets Win-Pilot keep going while you use the mouse or keyboard.

Version 0.6.0 rebuilds the settings card as one compact panel and ships a new product icon. The helper starts faster: the WGC bridge is no longer re-copied when unchanged, and large screenshot replies are framed in linear time. On the task desktop, foreground coordinate clicks now validate `expected_name`, a screenshot clears `observation_required`, an idle UU (NetEase GameViewer) no longer blocks it while an attached UU viewer still does, and closing it restores any main-desktop display scale a remote-control product changed during logoff.

Version 0.5.0 makes the task desktop use the same pixel size and scale factor as the primary display, and refuses to open it while a remote-control product is attached: by default the action runs on the current desktop instead, and `remoteControlPolicy: refuse` stops instead. It also merges the contributor fix that returns thenables from the skill provider and keeps control-action results lossless JSON, and stops copying bundles with `fs.cpSync`, which terminates the host on a non-ASCII install path such as `C:\Users\<中文名>\.dsh`.

Version 0.4.0 connects DSH native tools, CLI children and MCP children to the host’s current settings. Independent hosts keep their own defaults. The top status pill aggregates concurrent owners and offers pause, resume and end controls; task setup and sign-in waits remain visible. The settings card reports installed and running versions and offers safe reload when supported.

`win-pilot session` accepts JSON Lines on stdin and emits one response per request, preserving request `id` values. Keep stdin open between observation and input so snapshots and browser claims remain in the same runtime. Send `{"id":"done","action":"session_close"}` or close stdin to cancel outstanding work and release control. One-shot `request` commands still have separate lifetimes.

Version 0.3.1 applies desktop setting changes within existing chats and keeps the running pill visible for CLI observations and long actions. Switching requires fresh discovery before input.

Version 0.3.0 adds session-scoped `stop` / `resume`, queued and active request cancellation, and atomic per-user control ownership. Observation remains available after stopping. Desktop accessibility uses stable sparse indexes and model-visible `full` / `delta` / `no_change` trees; hidden observations do not advance that baseline. Rich `paste` accepts `format: text | html | md` and restores supported original clipboard formats unless the user changes the clipboard meanwhile. Markdown conversion covers a limited subset.

Browser additions are `browser_frames`, `browser_filechooser`, `browser_claim_tab`, and `browser_finalize`. Same-origin child frames use `frame_id` and semantic references; cross-origin/OOPIF frames are explicitly rejected. Claims bind to the current control session: keep `claim_id` for mutations, then finalize to release without activating the tab. Arm a chooser before opening it, read its event, and pass the single-use `filechooser_id` plus explicit absolute paths to `browser_upload` within 60 seconds. The provider uses explicit loopback CDP and does not include a user-browser extension.

The browser channel reports what a click can actually reach. Controls drawn with `opacity: 0` or without a layout box are omitted from a snapshot, an element under an overlay carries `covered_by`, and a real click on a covered target is refused with `error_code: click_intercepted` plus `intercepted_by` instead of reporting a success that landed somewhere else; `force_click: true` dispatches anyway. `browser_click` accepts `button` (left/right/middle) and `click_count` (1-3). `browser_hover` opens hover-only menus, `browser_select` chooses a native option by label, value or index and reports the result, `browser_scroll` moves both axes and answers `scroll_no_effect` instead of a false success, and `browser_screenshot` captures the viewport, one element via `selector`, or the whole page with `full_page: true`. A blocking native JavaScript dialog is reported as `javascript_dialog_open` and answered with `browser_dialog` (`accept`, `prompt_text`) rather than stalling the tab. `browser_wait` also accepts a CSS `selector`, and cross-origin navigation or requests need the target listed in `allowed_origins` — no site is special-cased.

Native cancellation checks run between OS calls. A blocked UIA/system call may require bounded process termination and return an unknown outcome; inspect before further input. Clipboard restoration has no OS-level compare-and-swap guarantee.

MCP and plugin hosts expose `computer`. Shell-only hosts use the identical JSON interface:

```powershell
win-pilot request --payload '{"action":"list_apps"}' --json
win-pilot request --payload '{"action":"get_window_state","hwnd":12345,"include_text":true}' --json
win-pilot request --payload '{"action":"click","hwnd":12345,"element_index":7,"snapshot_id":"<snapshot>"}' --json
```

| Family | Actions | Main inputs |
|---|---|---|
| Discovery | `list_apps`, `list_windows`, `get_app_identity` | `app`, `hwnd` |
| Observation | `get_window_state`, `get_window`, `screenshot` | `include_text`, `include_screenshot` |
| Pointer | `click`, `double_click`, `mouse_move`, `drag`, `scroll` | `x`, `y`, `element_index`, `snapshot_id` |
| Keyboard | `type_text`, `press_key`, `hold_key`, `set_value` | `text`, `key`, `keys`, `duration_ms` |
| Windows | `launch_app`, `activate_window`, `minimize_window`, `close_window` | `name`, `hwnd`, `foreground` |
| Browser | `browser_state`, `browser_observe`, `browser_open`, `browser_click`, `browser_click_text`, `browser_click_point`, `browser_hover`, `browser_select`, `browser_type`, `browser_replace`, `browser_key`, `browser_upload`, `browser_scroll`, `browser_screenshot`, `browser_dialog` | `browser`, `tab_id`, `browser_element`, `screenshot_id`, `url` |
| Sequencing | `wait`, batched `actions` | `seconds`, `when`, `expect` |

The live MCP `tools/list` result is authoritative for the complete parameter schema and defaults.

## How it works

```text
Windows Agent
  ├─ Agent Plugin ─┐
  ├─ stdio MCP ────┼─> Win-Pilot runtime ─> PowerShell helper ─> UIA / Win32 / WGC
  ├─ CLI + Skill ──┤          └────────────> CDP provider ─────> isolated Edge
  └─ Native Adapter┘
```

The runtime is the deep module: it owns action semantics and results. Adapters only register and render its interface, so fixes remain local and every host receives the same behavior.

## Security and privacy

Win-Pilot runs with the Windows user's permissions. It contains no telemetry and does not upload screenshots. Browser navigation makes ordinary network requests to requested sites. Installing the plugin does not bypass host approvals, sandbox rules, or task authorization.

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `computer` is absent | Plugin/MCP added after session start | Restart the agent or reload MCP servers |
| MCP exits immediately | Started inside an ephemeral sandbox command | Move it to the persistent host supervisor |
| `browser_endpoint required` | No owned browser exists | Launch Edge with `headless: true` first |
| Token is stale | Target state changed or token expired | Observe the same target again |
| Doctor fails | Runtime prerequisite missing | Inspect `win-pilot doctor --probe --json` |
| `computer use provider ... already registered` | Another DSH computer-use provider is enabled | Keep only one desktop provider enabled |

Compatibility-build diagnostics currently use `%TEMP%\win-pilot-diag.log`.

## Development

```powershell
git clone https://github.com/JeremyWangCY/win-pilot.git
cd win-pilot
npm run build:wgc
npm run build:desktop
npm run test:desktop
npm test
npm pack --dry-run
```

Tests exercise the public CLI protocol, MCP discovery/calls, plugin manifest, installation plans, and owned Windows/browser fixtures.

## License

[MIT](./LICENSE)
