## win-pilot 0.6.8

### Highlights

- **Task Desktop Minimize Button**:
  - Added a standard minimize (`—`) button to the Task Desktop floating window toolbar (`[ 接管 ] [ — ] [ ⤢ ] [ 📌 ] [ × ]`) and enabled `WS_MINIMIZEBOX | WS_SYSMENU` on the borderless form so both the toolbar button and Windows taskbar icon cleanly minimize/restore the window while AI continues running inside the child session.
  - Updated `hand_off` to restore the Task Desktop window from minimized state (`SW_RESTORE`) automatically whenever human intervention is needed.

### Install

```bash
npm install -g win-pilot@0.6.8
```
