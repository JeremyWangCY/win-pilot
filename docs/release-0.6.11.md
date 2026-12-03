# Win-Pilot v0.6.11

## Highlights

- **`available_actions` on every observed element**: `get_window_state` and `elements` now tag each node with the UIA actions it actually supports (`invoke`, `set_value` when writable, `select`, `toggle`, `expand`/`collapse`, `scroll`), on both the compact accessibility tree lines and the full element listing. Agents stop guessing which `secondary_action` a control accepts. Existing `invokable`, `selected`, and `element_id` fields are unchanged.
- **Chromium/Electron anonymous wrapper skipping**: Windows whose class is `Chrome_WidgetWin_1` drop structural `Group`/`Custom`/`Pane` wrappers that carry no name, no `AutomationId`, no value, and no actionable pattern. Pruned wrappers are reported as `wrappers_skipped`, and named, ID-bearing, valued, or actionable containers are always preserved. Electron apps such as chat clients and note apps shrink substantially per observation.
- **`skeleton` + `root_element_id` subtree drill-down**: `get_window_state` and `elements` accept `skeleton: true` for a depth-capped structural map (with `[id=...]` markers), then `root_element_id` to walk only the target subtree. `root_element_id` resolves through the stable element identity and fails closed with `element_not_found` when the ID is empty or gone. This is the intended fix for one-shot observations that cost 10k–20k tokens.
- **Unified `npm run verify` gate**: `test:desktop`, the native protocol tests, the Task Desktop UI tests, and `npm test` now run as one gate in both CI and publish, so a release cannot skip the WinForms UI suite.

## Documentation

- **Redesigned bilingual README** with a Warm Studio visual system: hero, numbered section headers, architecture map, Task Desktop lifecycle, and a semantic-UIA proof card. Both READMEs dropped from 253 lines / ~20 KB to 132 lines / ~9.7 KB.
- Added an **ego-browser (ego lite)** recommendation: Win-Pilot keeps its own browser channel off by default, so browser work belongs to a browser built for human-agent collaboration.
- Added `test/uia-tree-upgrades.check.mjs`, `test/workflow-gate.check.mjs`, and `test/readme-task-desktop-contract.check.mjs` so the tree contract, the CI gate, and the README claims cannot silently regress.

## Upgrade

```powershell
npm install -g win-pilot@latest
win-pilot doctor --probe   # expects version 0.6.11, platform win32, all required checks ok
```

No configuration migration is required. `available_actions` and `wrappers_skipped` are additive fields; existing callers that ignore them keep working unchanged.
