use serde::Serialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use std::path::Path;
use std::time::{Duration, Instant};
use windows::core::PWSTR;
use windows::Win32::Foundation::{BOOL, HWND, LPARAM, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Graphics::Gdi::{
    EnumDisplayMonitors, GetMonitorInfoW, HDC, HMONITOR, MONITORINFOEXW,
};
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::System::StationsAndDesktops::{
    CloseDesktop, GetUserObjectInformationW, OpenInputDesktop, DESKTOP_ACCESS_FLAGS,
    DESKTOP_CONTROL_FLAGS, UOI_NAME,
};
use windows::Win32::System::Threading::{
    AttachThreadInput, GetCurrentProcessId, GetCurrentThreadId, OpenProcess,
    QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::HiDpi::{GetDpiForMonitor, MDT_EFFECTIVE_DPI};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_MOUSE, MOUSEEVENTF_MOVE, MOUSEINPUT,
};
use windows::Win32::UI::WindowsAndMessaging::{
    AllowSetForegroundWindow, BringWindowToTop, EnumWindows, GetClassNameW, GetCursorPos,
    GetForegroundWindow, GetSystemMetrics, GetWindowRect, GetWindowTextLengthW, GetWindowTextW,
    GetWindowThreadProcessId, IsChild, IsIconic, IsWindow, IsWindowVisible, SendMessageTimeoutW,
    SetForegroundWindow, ShowWindow, SwitchToThisWindow, ASFW_ANY, SMTO_ABORTIFHUNG,
    SM_REMOTESESSION, SW_MINIMIZE, SW_RESTORE, WM_CLOSE,
};

#[derive(Clone, Debug, Serialize)]
pub struct WinRect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Clone, Debug)]
pub struct WindowInfo {
    pub hwnd: isize,
    pub pid: u32,
    pub process_name: String,
    pub executable_path: String,
    pub title: String,
    pub class_name: String,
    pub rect: WinRect,
    pub minimized: bool,
    pub foreground: bool,
}

impl WindowInfo {
    pub fn identity_key(&self) -> String {
        if !self.executable_path.is_empty() {
            format!("win32:{}", self.executable_path.to_lowercase())
        } else {
            format!("win32:{}", self.process_name.to_lowercase())
        }
    }

    pub fn to_identity_json(&self) -> Value {
        let file_name = Path::new(&self.executable_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        let identity_key = if !self.executable_path.is_empty() {
            format!("win32:{}", self.executable_path.to_lowercase())
        } else {
            format!("win32:{}", self.process_name.to_lowercase())
        };
        json!({
            "kind": "win32",
            "identity_key": identity_key,
            "pid": self.pid,
            "process_name": self.process_name,
            "executable_path": self.executable_path,
            "file_name": file_name,
            "parent_pid": 0,
            "process_tree_root_pid": self.pid,
        })
    }

    pub fn to_compact_json(&self) -> Value {
        json!({
            "id": self.hwnd,
            "hwnd": self.hwnd,
            "app": self.process_name,
            "title": self.title,
            "pid": self.pid,
            "process_name": self.process_name,
            "class_name": self.class_name,
            "rect": self.rect,
            "minimized": self.minimized,
            "foreground": self.foreground,
        })
    }

    pub fn to_json(&self) -> Value {
        let file_name = Path::new(&self.executable_path)
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_string();
        let identity_key = if !self.executable_path.is_empty() {
            format!("win32:{}", self.executable_path.to_lowercase())
        } else {
            format!("win32:{}", self.process_name.to_lowercase())
        };
        json!({
            "id": self.hwnd,
            "hwnd": self.hwnd,
            "app": self.process_name,
            "title": self.title,
            "pid": self.pid,
            "process_name": self.process_name,
            "class_name": self.class_name,
            "rect": self.rect,
            "minimized": self.minimized,
            "foreground": self.foreground,
            "app_identity": {
                "kind": "win32",
                "identity_key": identity_key,
                "pid": self.pid,
                "process_name": self.process_name,
                "executable_path": self.executable_path,
                "file_name": file_name,
            }
        })
    }
}

pub fn get_window_text(hwnd: HWND) -> String {
    unsafe {
        let len = GetWindowTextLengthW(hwnd);
        if len <= 0 {
            return String::new();
        }
        let mut buf = vec![0u16; (len + 1) as usize];
        let copied = GetWindowTextW(hwnd, &mut buf);
        if copied <= 0 {
            return String::new();
        }
        OsString::from_wide(&buf[..copied as usize])
            .to_string_lossy()
            .into_owned()
    }
}

pub fn get_window_class_name(hwnd: HWND) -> String {
    unsafe {
        let mut buf = [0u16; 256];
        let copied = GetClassNameW(hwnd, &mut buf);
        if copied <= 0 {
            return String::new();
        }
        OsString::from_wide(&buf[..copied as usize])
            .to_string_lossy()
            .into_owned()
    }
}

pub fn get_dwm_rect(hwnd: HWND) -> WinRect {
    unsafe {
        let mut r = RECT::default();
        let hr = DwmGetWindowAttribute(
            hwnd,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            &mut r as *mut RECT as *mut _,
            std::mem::size_of::<RECT>() as u32,
        );
        if hr.is_err() || r.right <= r.left || r.bottom <= r.top {
            let _ = GetWindowRect(hwnd, &mut r);
        }
        WinRect {
            x: r.left,
            y: r.top,
            width: (r.right - r.left).max(0),
            height: (r.bottom - r.top).max(0),
        }
    }
}

pub fn get_process_info(pid: u32, cache: &mut HashMap<u32, (String, String)>) -> (String, String) {
    if let Some(cached) = cache.get(&pid) {
        return cached.clone();
    }
    let mut exe_path = String::new();
    let mut proc_name = String::new();
    unsafe {
        if let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) {
            let mut buf = vec![0u16; 1024];
            let mut size = buf.len() as u32;
            if QueryFullProcessImageNameW(
                handle,
                PROCESS_NAME_WIN32,
                PWSTR(buf.as_mut_ptr()),
                &mut size,
            )
            .is_ok()
                && size > 0
            {
                exe_path = OsString::from_wide(&buf[..size as usize])
                    .to_string_lossy()
                    .into_owned();
                if let Some(stem) = Path::new(&exe_path).file_stem().and_then(|s| s.to_str()) {
                    proc_name = stem.to_string();
                }
            }
            let _ = windows::Win32::Foundation::CloseHandle(handle);
        }
    }
    cache.insert(pid, (proc_name.clone(), exe_path.clone()));
    (proc_name, exe_path)
}

struct EnumState {
    fg: HWND,
    pid_cache: HashMap<u32, (String, String)>,
    windows: Vec<WindowInfo>,
}

unsafe extern "system" fn enum_windows_proc(hwnd: HWND, lparam: LPARAM) -> BOOL {
    let state = &mut *(lparam.0 as *mut EnumState);
    if !IsWindowVisible(hwnd).as_bool() {
        return BOOL(1);
    }
    let title = get_window_text(hwnd);
    if title.trim().is_empty() {
        return BOOL(1);
    }
    let minimized = IsIconic(hwnd).as_bool();
    let rect = get_dwm_rect(hwnd);
    if !minimized && (rect.width < 50 || rect.height < 32) {
        return BOOL(1);
    }
    let mut pid = 0u32;
    GetWindowThreadProcessId(hwnd, Some(&mut pid));
    let (process_name, executable_path) = get_process_info(pid, &mut state.pid_cache);
    let class_name = get_window_class_name(hwnd);
    let foreground = !minimized && state.fg == hwnd;
    state.windows.push(WindowInfo {
        hwnd: hwnd.0 as isize,
        pid,
        process_name,
        executable_path,
        title,
        class_name,
        rect,
        minimized,
        foreground,
    });
    BOOL(1)
}

pub fn enum_windows() -> Vec<WindowInfo> {
    let mut state = EnumState {
        fg: unsafe { GetForegroundWindow() },
        pid_cache: HashMap::new(),
        windows: Vec::with_capacity(64),
    };
    unsafe {
        let _ = EnumWindows(
            Some(enum_windows_proc),
            LPARAM(&mut state as *mut EnumState as isize),
        );
    }
    state.windows
}

pub fn filter_windows(app: Option<&str>) -> Vec<WindowInfo> {
    let all = enum_windows();
    let Some(q) = app.map(str::trim).filter(|s| !s.is_empty()) else {
        return all;
    };
    let ql = q.to_lowercase();
    let pid_query: Option<u32> = ql
        .strip_prefix("pid:")
        .unwrap_or(&ql)
        .parse::<u32>()
        .ok();
    let exe_stem = ql.strip_suffix(".exe").unwrap_or(&ql);
    all.into_iter()
        .filter(|w| {
            if let Some(pid) = pid_query {
                if w.pid == pid {
                    return true;
                }
            }
            let proc_l = w.process_name.to_lowercase();
            proc_l.contains(&ql)
                || proc_l.contains(exe_stem)
                || w.title.to_lowercase().contains(&ql)
        })
        .collect()
}

pub fn filter_windows_by_identity(app: Option<&str>, identity_key: Option<&str>) -> Vec<WindowInfo> {
    let mut list = filter_windows(app);
    if let Some(ik) = identity_key.map(str::trim).filter(|s| !s.is_empty()) {
        let ik_lower = ik.to_lowercase();
        list.retain(|w| w.identity_key().to_lowercase() == ik_lower);
    }
    list
}

pub fn resolve_target_window(
    app: Option<&str>,
    hwnd_opt: Option<i64>,
    window_index: usize,
) -> Result<WindowInfo, String> {
    if let Some(h) = hwnd_opt.filter(|&v| v > 0) {
        let hwnd = HWND(h as *mut _);
        unsafe {
            if !IsWindow(hwnd).as_bool() {
                return Err(format!("window_not_found: hwnd {h}"));
            }
        }
        let mut pid = 0u32;
        unsafe {
            GetWindowThreadProcessId(hwnd, Some(&mut pid));
        }
        let mut cache = HashMap::new();
        let (process_name, executable_path) = get_process_info(pid, &mut cache);
        let minimized = unsafe { IsIconic(hwnd).as_bool() };
        let fg = unsafe { GetForegroundWindow() };
        return Ok(WindowInfo {
            hwnd: h as isize,
            pid,
            process_name,
            executable_path,
            title: get_window_text(hwnd),
            class_name: get_window_class_name(hwnd),
            rect: get_dwm_rect(hwnd),
            minimized,
            foreground: !minimized && fg == hwnd,
        });
    }
    let cands = filter_windows(app);
    if cands.is_empty() {
        let label = app.unwrap_or("");
        return Err(format!("app_not_found: no window matched '{label}'"));
    }
    let idx = if window_index < cands.len() {
        window_index
    } else {
        0
    };
    Ok(cands.into_iter().nth(idx).unwrap())
}

pub fn cursor_position() -> Value {
    let mut pt = POINT::default();
    unsafe {
        let _ = GetCursorPos(&mut pt);
    }
    let displays_val = list_displays();
    let mut display_index = 1usize;
    if let Some(arr) = displays_val["displays"].as_array() {
        for d in arr {
            let bx = d["bounds"]["x"].as_i64().unwrap_or(0) as i32;
            let by = d["bounds"]["y"].as_i64().unwrap_or(0) as i32;
            let bw = d["bounds"]["width"].as_i64().unwrap_or(0) as i32;
            let bh = d["bounds"]["height"].as_i64().unwrap_or(0) as i32;
            if pt.x >= bx && pt.x < bx + bw && pt.y >= by && pt.y < by + bh {
                display_index = d["index"].as_u64().unwrap_or(1) as usize;
                break;
            }
        }
    }
    json!({
        "ok": true,
        "engine": "rust_native",
        "x": pt.x,
        "y": pt.y,
        "position": { "x": pt.x, "y": pt.y },
        "display": display_index,
        "message": format!("Cursor at ({}, {}) on display {}", pt.x, pt.y, display_index)
    })
}

struct MonitorEnumState {
    displays: Vec<Value>,
}

unsafe extern "system" fn enum_monitor_proc(
    hmon: HMONITOR,
    _hdc: HDC,
    _lprect: *mut RECT,
    lparam: LPARAM,
) -> BOOL {
    let state = &mut *(lparam.0 as *mut MonitorEnumState);
    let mut info = MONITORINFOEXW::default();
    info.monitorInfo.cbSize = std::mem::size_of::<MONITORINFOEXW>() as u32;
    if GetMonitorInfoW(hmon, &mut info.monitorInfo as *mut _).as_bool() {
        let r = info.monitorInfo.rcMonitor;
        let primary = (info.monitorInfo.dwFlags & 1) != 0;
        let mut dpi_x = 96u32;
        let mut dpi_y = 96u32;
        let _ = GetDpiForMonitor(hmon, MDT_EFFECTIVE_DPI, &mut dpi_x, &mut dpi_y);
        let idx = state.displays.len() + 1;
        state.displays.push(json!({
            "index": idx,
            "primary": primary,
            "dpi": dpi_x,
            "scale": (dpi_x as f64 / 96.0 * 100.0).round() / 100.0,
            "rect": {
                "x": r.left,
                "y": r.top,
                "width": r.right - r.left,
                "height": r.bottom - r.top,
            }
        }));
    }
    BOOL(1)
}

pub fn read_input_desktop_status() -> (bool, String) {
    unsafe {
        let Ok(hdesk) = OpenInputDesktop(DESKTOP_CONTROL_FLAGS(0), false, DESKTOP_ACCESS_FLAGS(1)) else {
            return (false, String::new());
        };
        let mut buf = [0u16; 256];
        let mut needed = 0u32;
        let ok = GetUserObjectInformationW(
            windows::Win32::Foundation::HANDLE(hdesk.0),
            UOI_NAME,
            Some(buf.as_mut_ptr() as *mut _),
            (buf.len() * 2) as u32,
            Some(&mut needed),
        )
        .is_ok();
        let _ = CloseDesktop(hdesk);
        if !ok {
            return (false, String::new());
        }
        let len = buf.iter().position(|&c| c == 0).unwrap_or(buf.len());
        let name = OsString::from_wide(&buf[..len])
            .to_string_lossy()
            .into_owned();
        let ready = name.eq_ignore_ascii_case("Default");
        (ready, name)
    }
}

pub fn list_displays() -> Value {
    let mut state = MonitorEnumState {
        displays: Vec::new(),
    };
    unsafe {
        let _ = EnumDisplayMonitors(
            HDC::default(),
            None,
            Some(enum_monitor_proc),
            LPARAM(&mut state as *mut MonitorEnumState as isize),
        );
    }
    let (input_desktop_ready, input_desktop_name) = read_input_desktop_status();
    let count = state.displays.len();
    json!({
        "ok": true,
        "engine": "rust_native",
        "displays": state.displays,
        "count": count,
        "input_desktop_ready": input_desktop_ready,
        "input_desktop_name": input_desktop_name,
        "message": format!("Found {count} display(s)")
    })
}

pub fn activate_window(win: &WindowInfo, timeout_ms: u64) -> Value {
    let hwnd = HWND(win.hwnd as *mut _);
    let budget = timeout_ms.clamp(150, 10_000);
    let start = Instant::now();
    let mut attempts = 0u32;
    let mut focused = false;
    unsafe {
        if IsIconic(hwnd).as_bool() {
            let _ = ShowWindow(hwnd, SW_RESTORE);
        }
        let _ = AllowSetForegroundWindow(ASFW_ANY);
        let my_tid = GetCurrentThreadId();
        let mut target_pid = 0u32;
        let target_tid = GetWindowThreadProcessId(hwnd, Some(&mut target_pid));
        loop {
            attempts += 1;
            let fg_before = GetForegroundWindow();
            let mut fg_pid = 0u32;
            let fg_tid = if !fg_before.0.is_null() {
                GetWindowThreadProcessId(fg_before, Some(&mut fg_pid))
            } else {
                0
            };
            let attach_fg = fg_tid != 0 && my_tid != fg_tid && AttachThreadInput(my_tid, fg_tid, true).as_bool();
            let attach_target = fg_tid == 0 && target_tid != 0 && my_tid != target_tid && AttachThreadInput(my_tid, target_tid, true).as_bool();
            let _ = BringWindowToTop(hwnd);
            if !SetForegroundWindow(hwnd).as_bool() && GetForegroundWindow().0.is_null() {
                if attempts >= 2 {
                    // Zero-delta self-tagged mouse move wakes an RDP child session's foreground
                    // lock without moving the cursor or dismissing any open menu/dialog.
                    let nudge = [INPUT {
                        r#type: INPUT_MOUSE,
                        Anonymous: INPUT_0 {
                            mi: MOUSEINPUT {
                                dx: 0,
                                dy: 0,
                                mouseData: 0,
                                dwFlags: MOUSEEVENTF_MOVE,
                                time: 0,
                                dwExtraInfo: crate::input::WIN_PILOT_SELF_TAG,
                            },
                        },
                    }];
                    let _ = SendInput(&nudge, std::mem::size_of::<INPUT>() as i32);
                }
                SwitchToThisWindow(hwnd, true);
                let _ = SetForegroundWindow(hwnd);
            }
            if attach_target {
                let _ = AttachThreadInput(my_tid, target_tid, false);
            }
            if attach_fg {
                let _ = AttachThreadInput(my_tid, fg_tid, false);
            }
            let step = if attempts == 1 { 80 } else { 80 };
            let elapsed = start.elapsed().as_millis() as u64;
            let fg = GetForegroundWindow();
            if fg == hwnd || IsChild(hwnd, fg).as_bool() {
                focused = true;
                break;
            }
            if elapsed >= budget {
                break;
            }
            let wait = step.min(budget - elapsed);
            if wait > 0 {
                std::thread::sleep(Duration::from_millis(wait));
            }
            let fg2 = GetForegroundWindow();
            if fg2 == hwnd || IsChild(hwnd, fg2).as_bool() {
                focused = true;
                break;
            }
        }
    }
    if focused {
        return json!({
            "ok": true,
            "hwnd": win.hwnd,
            "title": win.title,
            "activated": true,
            "message": format!("Activated window '{}' (hwnd={}, activated=True)", win.title, win.hwnd)
        });
    }
    let fg = unsafe { GetForegroundWindow() };
    let fg_hwnd = fg.0 as isize;
    let mut fg_pid = 0u32;
    if fg_hwnd != 0 {
        unsafe {
            GetWindowThreadProcessId(fg, Some(&mut fg_pid));
        }
    }
    let mut cache = HashMap::new();
    let (fg_proc, _) = if fg_pid > 0 {
        get_process_info(fg_pid, &mut cache)
    } else {
        (String::new(), String::new())
    };
    let fg_title = if fg_hwnd != 0 {
        get_window_text(fg)
    } else {
        String::new()
    };
    let mut sid = 0u32;
    let has_sid = unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut sid).is_ok() };
    let is_remote = unsafe { GetSystemMetrics(SM_REMOTESESSION) != 0 };
    let reason = if fg_hwnd == 0 {
        "no_foreground_window_or_session_detached"
    } else {
        "foreground_lock_timeout"
    };
    let elapsed_ms = start.elapsed().as_millis() as u64;
    let diag = json!({
        "target_hwnd": win.hwnd,
        "foreground_hwnd": fg_hwnd,
        "foreground_pid": fg_pid,
        "foreground_process": fg_proc,
        "foreground_title": fg_title,
        "windows_session_id": if has_sid { Value::from(sid) } else { Value::Null },
        "is_remote_session": is_remote,
        "attempts": attempts,
        "elapsed_ms": elapsed_ms,
        "timeout_ms": budget,
        "reason": reason,
    });
    json!({
        "ok": false,
        "error_code": "foreground_activation_unconfirmed",
        "outcome": "not_executed",
        "hwnd": win.hwnd,
        "title": win.title,
        "activated": false,
        "foreground_diagnostics": diag,
        "message": format!(
            "foreground_activation_unconfirmed: target hwnd {} did not become foreground after {} attempts ({}ms, reason={}); foreground held by hwnd={} pid={} process='{}' title='{}' (session={}, remote={}); no real input was sent{}",
            win.hwnd, attempts, elapsed_ms, reason, fg_hwnd, fg_pid, fg_proc, fg_title,
            if has_sid { sid.to_string() } else { "null".to_string() }, is_remote,
            if reason == "no_foreground_window_or_session_detached" {
                ". The child session input desktop is detached — use UIA background actions (invoke/set_value) or call task_desktop restart instead of retrying SendInput."
            } else { "" }
        )
    })
}

pub fn minimize_window(win: &WindowInfo) -> Value {
    let hwnd = HWND(win.hwnd as *mut _);
    unsafe {
        let _ = ShowWindow(hwnd, SW_MINIMIZE);
    }
    let mut minimized = false;
    for _ in 0..10 {
        if unsafe { IsIconic(hwnd).as_bool() } {
            minimized = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(30));
    }
    if minimized {
        json!({
            "ok": true,
            "hwnd": win.hwnd,
            "title": win.title,
            "minimized": true,
            "message": format!("Minimized window '{}' (hwnd={})", win.title, win.hwnd)
        })
    } else {
        json!({
            "ok": false,
            "error_code": "window_minimize_unconfirmed",
            "outcome": "unknown",
            "hwnd": win.hwnd,
            "title": win.title,
            "minimized": false,
            "message": "window_minimize_unconfirmed: ShowWindow(SW_MINIMIZE) returned but the target is not minimized"
        })
    }
}

pub fn close_window(win: &WindowInfo) -> Value {
    let hwnd = HWND(win.hwnd as *mut _);
    let mut res = 0usize;
    let send_ok = unsafe {
        SendMessageTimeoutW(
            hwnd,
            WM_CLOSE,
            WPARAM(0),
            LPARAM(0),
            SMTO_ABORTIFHUNG,
            3000,
            Some(&mut res),
        )
        .0 != 0
    };
    let mut closed = false;
    for _ in 0..10 {
        if !unsafe { IsWindow(hwnd).as_bool() } {
            closed = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(40));
    }
    if closed {
        json!({
            "ok": true,
            "hwnd": win.hwnd,
            "title": win.title,
            "close_dispatched": send_ok,
            "closed": true,
            "message": format!("Closed window '{}' (hwnd={})", win.title, win.hwnd)
        })
    } else {
        json!({
            "ok": false,
            "error_code": "window_close_unconfirmed",
            "outcome": "unknown",
            "needs_observation": true,
            "hwnd": win.hwnd,
            "title": win.title,
            "close_dispatched": send_ok,
            "closed": false,
            "message": format!("Close request was sent to '{}', but the window remained open; inspect it before retrying", win.title)
        })
    }
}
