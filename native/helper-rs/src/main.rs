mod capture;
mod input;
mod uia;
mod win32;

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::io::{self, BufRead, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::{Duration, Instant};
use uia::UiaEngine;

static EMERGENCY_STOP: AtomicBool = AtomicBool::new(false);
static ESC_HELD: AtomicBool = AtomicBool::new(false);
static LAST_ESC_DOWN_MS: AtomicU64 = AtomicU64::new(0);
static START_INSTANT: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();

fn now_ms() -> u64 {
    START_INSTANT
        .get_or_init(Instant::now)
        .elapsed()
        .as_millis() as u64
        + 1
}

fn record_esc_key_event(msg: u32, vk_code: u32, extra_info: usize, ts_ms: u64) {
    if extra_info == input::WIN_PILOT_SELF_TAG || vk_code != 0x1B {
        return;
    }
    if msg == 0x0101 || msg == 0x0105 {
        ESC_HELD.store(false, Ordering::Relaxed);
    } else if msg == 0x0100 || msg == 0x0104 {
        if !ESC_HELD.swap(true, Ordering::Relaxed) {
            let prev = LAST_ESC_DOWN_MS.load(Ordering::Relaxed);
            if prev > 0 && ts_ms >= prev + 20 && ts_ms <= prev + 450 {
                EMERGENCY_STOP.store(true, Ordering::Release);
                LAST_ESC_DOWN_MS.store(0, Ordering::Relaxed);
            } else {
                LAST_ESC_DOWN_MS.store(ts_ms, Ordering::Relaxed);
            }
        }
    }
}

unsafe extern "system" fn ll_keyboard_proc(
    code: i32,
    wparam: windows::Win32::Foundation::WPARAM,
    lparam: windows::Win32::Foundation::LPARAM,
) -> windows::Win32::Foundation::LRESULT {
    use windows::Win32::UI::WindowsAndMessaging::{CallNextHookEx, KBDLLHOOKSTRUCT};
    if code >= 0 && lparam.0 != 0 {
        let info = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
        record_esc_key_event(wparam.0 as u32, info.vkCode, info.dwExtraInfo, now_ms());
    }
    CallNextHookEx(None, code, wparam, lparam)
}

fn spawn_emergency_stop_hook() {
    let _ = START_INSTANT.set(Instant::now());
    std::thread::spawn(|| unsafe {
        use windows::Win32::Foundation::HWND;
        use windows::Win32::UI::WindowsAndMessaging::{
            DispatchMessageW, GetMessageW, SetWindowsHookExW, TranslateMessage,
            UnhookWindowsHookEx, MSG, WH_KEYBOARD_LL,
        };
        let Ok(hook) = SetWindowsHookExW(WH_KEYBOARD_LL, Some(ll_keyboard_proc), None, 0) else {
            return;
        };
        let mut msg = MSG::default();
        while GetMessageW(&mut msg, HWND::default(), 0, 0).0 > 0 {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        let _ = UnhookWindowsHookEx(hook);
    });
}

fn get_str<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(|x| x.as_str())
}

fn get_i64(v: &Value, key: &str) -> Option<i64> {
    v.get(key).and_then(|x| {
        x.as_i64()
            .or_else(|| x.as_str().and_then(|s| s.parse::<i64>().ok()))
    })
}

fn get_bool(v: &Value, key: &str, default: bool) -> bool {
    v.get(key).and_then(|x| x.as_bool()).unwrap_or(default)
}

fn clamp_activation_timeout(req: &Value) -> u64 {
    let raw = get_i64(req, "activation_timeout_ms").unwrap_or(1000).max(150) as u64;
    if let Some(budget) = get_i64(req, "request_budget_ms").filter(|&b| b > 0) {
        let cap = (budget as u64).saturating_sub(250).max(150);
        raw.min(cap)
    } else {
        raw
    }
}

fn dispatch(engine: &mut Option<UiaEngine>, req: &Value) -> Value {
    let action = get_str(req, "action").unwrap_or("");
    let clears_emergency = matches!(action, "stop" | "get_window_state" | "screenshot");
    let read_only_allowed = matches!(
        action,
        "list_apps"
            | "list_windows"
            | "get_window"
            | "list_displays"
            | "cursor_position"
            | "clear_snapshot"
            | "owns_snapshot"
    );
    if EMERGENCY_STOP.load(Ordering::Acquire) && !clears_emergency && !read_only_allowed {
        let mut reply = json!({
            "ok": false,
            "action": action,
            "error_code": "emergency_stop",
            "outcome": "not_executed",
            "message": "emergency_stop: user pressed Escape twice to halt Win-Pilot"
        });
        if let Some(id) = req.get("id") {
            reply["id"] = id.clone();
        }
        return reply;
    }
    if clears_emergency {
        EMERGENCY_STOP.store(false, Ordering::Release);
        LAST_ESC_DOWN_MS.store(0, Ordering::Relaxed);
        ESC_HELD.store(false, Ordering::Relaxed);
    }
    let mut reply = match action {
        "list_apps" => {
            let wins = win32::enum_windows();
            let mut by_app: BTreeMap<String, (Vec<Value>, Value)> = BTreeMap::new();
            for w in &wins {
                let key = if w.process_name.is_empty() {
                    format!("pid:{}", w.pid)
                } else {
                    w.process_name.clone()
                };
                let entry = by_app
                    .entry(key)
                    .or_insert_with(|| (Vec::new(), w.to_identity_json()));
                entry.0.push(w.to_compact_json());
            }
            let apps: Vec<Value> = by_app
                .into_iter()
                .map(|(app, (windows, identity))| {
                    let first = windows.first().cloned().unwrap_or(Value::Null);
                    json!({
                        "id": app,
                        "name": app,
                        "displayName": app,
                        "isRunning": true,
                        "app": app,
                        "process_name": app,
                        "hwnd": first.get("hwnd").cloned().unwrap_or(Value::Null),
                        "pid": first.get("pid").cloned().unwrap_or(Value::Null),
                        "title": first.get("title").cloned().unwrap_or(Value::Null),
                        "identity": identity,
                        "window_count": windows.len(),
                        "windows": windows,
                    })
                })
                .collect();
            let app_count = apps.len();
            let win_count = wins.len();
            json!({
                "ok": true,
                "engine": "rust_native",
                "apps": apps,
                "message": format!("Found {app_count} apps / {win_count} windows")
            })
        }
        "list_windows" => {
            let app = get_str(req, "app");
            let identity_key = get_str(req, "identity_key");
            let wins = win32::filter_windows_by_identity(app, identity_key);
            let list: Vec<Value> = wins.iter().map(|w| w.to_compact_json()).collect();
            let count = list.len();
            json!({
                "ok": true,
                "engine": "rust_native",
                "windows": list,
                "count": count,
                "window_count": count,
                "message": format!("Found {count} window(s)")
            })
        }
        "get_window" => {
            let app = get_str(req, "app");
            let identity_key = get_str(req, "identity_key");
            let hwnd = get_i64(req, "hwnd");
            let idx = get_i64(req, "window_index").unwrap_or(0).max(0) as usize;
            let resolved = if hwnd.unwrap_or(0) > 0 {
                win32::resolve_target_window(app, hwnd, idx).and_then(|w| {
                    if let Some(ik) = identity_key.map(str::trim).filter(|s| !s.is_empty()) {
                        if w.identity_key().to_lowercase() != ik.to_lowercase() {
                            return Err(format!(
                                "target_validation_failed: hwnd {} belongs to '{}' rather than '{}'",
                                w.hwnd,
                                w.identity_key(),
                                ik
                            ));
                        }
                    }
                    Ok(w)
                })
            } else if let Some(ik) = identity_key.map(str::trim).filter(|s| !s.is_empty()) {
                let matches = win32::filter_windows_by_identity(app, Some(ik));
                let pos = if idx > 0 { idx - 1 } else { 0 };
                matches
                    .get(pos)
                    .cloned()
                    .ok_or_else(|| format!("window_not_found: no window matches identity_key '{ik}'"))
            } else {
                win32::resolve_target_window(app, hwnd, idx)
            };
            match resolved {
                Ok(w) => {
                    let wj = w.to_json();
                    let app_id = w.to_identity_json();
                    json!({
                        "ok": true,
                        "engine": "rust_native",
                        "window": wj,
                        "app_identity": app_id,
                        "hwnd": w.hwnd,
                        "title": w.title,
                        "pid": w.pid,
                        "process_name": w.process_name,
                        "rect": w.rect,
                        "minimized": w.minimized,
                        "message": format!("Window metadata for '{}' (hwnd={}, pid={})", w.title, w.hwnd, w.pid)
                    })
                }
                Err(msg) => {
                    let code = msg.split(':').next().unwrap_or("window_not_found");
                    json!({
                        "ok": false,
                        "error_code": code,
                        "outcome": "not_executed",
                        "message": msg
                    })
                }
            }
        }
        "list_displays" => win32::list_displays(),
        "cursor_position" => win32::cursor_position(),
        "read_clipboard" => input::read_clipboard(),
        "screenshot" => {
            let has_win = get_str(req, "app").is_some() || get_i64(req, "hwnd").is_some();
            if has_win {
                let app = get_str(req, "app");
                let hwnd = get_i64(req, "hwnd");
                let idx = get_i64(req, "window_index").unwrap_or(0).max(0) as usize;
                match win32::resolve_target_window(app, hwnd, idx) {
                    Ok(w) => {
                        let shot = capture::capture_window(&w);
                        if shot.get("path").and_then(|v| v.as_str()).is_some() {
                            json!({
                                "ok": true,
                                "engine": "rust_native",
                                "path": shot["path"],
                                "screenshot_id": shot["screenshot_id"],
                                "width": shot["width"],
                                "height": shot["height"],
                                "screenshot": shot,
                                "window": w.to_json(),
                                "message": format!("Captured window '{}'", w.title)
                            })
                        } else {
                            json!({
                                "ok": false,
                                "error_code": "unsupported_native_action",
                                "outcome": "not_executed",
                                "message": "native PrintWindow blank; fall back to WGC"
                            })
                        }
                    }
                    Err(msg) => {
                        let code = msg.split(':').next().unwrap_or("window_not_found");
                        json!({ "ok": false, "error_code": code, "outcome": "not_executed", "message": msg })
                    }
                }
            } else {
                capture::capture_screen()
            }
        }
        "press_key" => {
            let key = get_str(req, "key").unwrap_or("");
            let mods = get_str(req, "modifiers").unwrap_or("");
            let dispatch_mode = get_str(req, "dispatch").unwrap_or("background");
            let timeout = clamp_activation_timeout(req);
            let win_res = if get_str(req, "app").is_some() || get_i64(req, "hwnd").is_some() {
                let idx = get_i64(req, "window_index").unwrap_or(0).max(0) as usize;
                match win32::resolve_target_window(get_str(req, "app"), get_i64(req, "hwnd"), idx) {
                    Ok(w) => Some(w),
                    Err(msg) => {
                        let code = msg.split(':').next().unwrap_or("window_not_found");
                        return json!({ "ok": false, "action": action, "error_code": code, "outcome": "not_executed", "message": msg });
                    }
                }
            } else {
                None
            };
            input::press_key(win_res.as_ref(), key, mods, dispatch_mode, timeout)
        }
        "type_text" => {
            let text = get_str(req, "text").unwrap_or("");
            let dispatch_mode = get_str(req, "dispatch").unwrap_or("background");
            let timeout = clamp_activation_timeout(req);
            let win_res = if get_str(req, "app").is_some() || get_i64(req, "hwnd").is_some() {
                let idx = get_i64(req, "window_index").unwrap_or(0).max(0) as usize;
                match win32::resolve_target_window(get_str(req, "app"), get_i64(req, "hwnd"), idx) {
                    Ok(w) => Some(w),
                    Err(msg) => {
                        let code = msg.split(':').next().unwrap_or("window_not_found");
                        return json!({ "ok": false, "action": action, "error_code": code, "outcome": "not_executed", "message": msg });
                    }
                }
            } else {
                None
            };
            input::type_text(win_res.as_ref(), text, dispatch_mode, timeout)
        }
        "scroll" => {
            let dir = get_str(req, "direction").unwrap_or("down");
            let amount = get_i64(req, "amount").unwrap_or(3).max(1) as i32;
            let dispatch_mode = get_str(req, "dispatch").unwrap_or("background");
            let timeout = clamp_activation_timeout(req);
            let raw_x = get_i64(req, "x").unwrap_or(0) as i32;
            let raw_y = get_i64(req, "y").unwrap_or(0) as i32;
            let win_res = if get_str(req, "app").is_some() || get_i64(req, "hwnd").is_some() {
                let idx = get_i64(req, "window_index").unwrap_or(0).max(0) as usize;
                match win32::resolve_target_window(get_str(req, "app"), get_i64(req, "hwnd"), idx) {
                    Ok(w) => Some(w),
                    Err(msg) => {
                        let code = msg.split(':').next().unwrap_or("window_not_found");
                        return json!({ "ok": false, "action": action, "error_code": code, "outcome": "not_executed", "message": msg });
                    }
                }
            } else {
                None
            };
            let (sx, sy) = if let Some(w) = &win_res {
                (w.rect.x + raw_x, w.rect.y + raw_y)
            } else {
                (raw_x, raw_y)
            };
            input::scroll(win_res.as_ref(), sx, sy, dir, amount, dispatch_mode, timeout)
        }
        "activate_window" => {
            let app = get_str(req, "app");
            let hwnd = get_i64(req, "hwnd");
            let idx = get_i64(req, "window_index").unwrap_or(0).max(0) as usize;
            let timeout = clamp_activation_timeout(req);
            match win32::resolve_target_window(app, hwnd, idx) {
                Ok(w) => win32::activate_window(&w, timeout),
                Err(msg) => {
                    let code = msg.split(':').next().unwrap_or("window_not_found");
                    json!({ "ok": false, "error_code": code, "outcome": "not_executed", "message": msg })
                }
            }
        }
        "minimize_window" => {
            let app = get_str(req, "app");
            let hwnd = get_i64(req, "hwnd");
            let idx = get_i64(req, "window_index").unwrap_or(0).max(0) as usize;
            match win32::resolve_target_window(app, hwnd, idx) {
                Ok(w) => win32::minimize_window(&w),
                Err(msg) => {
                    let code = msg.split(':').next().unwrap_or("window_not_found");
                    json!({ "ok": false, "error_code": code, "outcome": "not_executed", "message": msg })
                }
            }
        }
        "close_window" => {
            let app = get_str(req, "app");
            let hwnd = get_i64(req, "hwnd");
            let idx = get_i64(req, "window_index").unwrap_or(0).max(0) as usize;
            match win32::resolve_target_window(app, hwnd, idx) {
                Ok(w) => win32::close_window(&w),
                Err(msg) => {
                    let code = msg.split(':').next().unwrap_or("window_not_found");
                    json!({ "ok": false, "error_code": code, "outcome": "not_executed", "message": msg })
                }
            }
        }
        "wait" => {
            let mut dur = req
                .get("duration_s")
                .and_then(|v| v.as_f64())
                .unwrap_or(1.0)
                .clamp(0.0, 30.0);
            if let Some(budget) = get_i64(req, "request_budget_ms").filter(|&b| b > 0) {
                let max_s = (budget as u64).saturating_sub(250) as f64 / 1000.0;
                dur = dur.min(max_s.max(0.0));
            }
            if dur > 0.0 {
                std::thread::sleep(Duration::from_secs_f64(dur));
            }
            json!({
                "ok": true,
                "duration_s": dur,
                "message": format!("Waited {dur} second(s)")
            })
        }
        "get_window_state" => {
            let app = get_str(req, "app");
            let hwnd = get_i64(req, "hwnd");
            let idx = get_i64(req, "window_index").unwrap_or(0).max(0) as usize;
            let csid = get_str(req, "control_session_id").unwrap_or("");
            let include_text = get_bool(req, "include_text", true);
            let skeleton = get_bool(req, "skeleton", false);
            let root_eid = get_str(req, "root_element_id");
            let disable_diffing = get_bool(req, "disable_diffing", false)
                || req.get("show_diff").and_then(|v| v.as_bool()) == Some(false);
            let tree_shown_to_model = get_bool(req, "tree_shown_to_model", true);
            match win32::resolve_target_window(app, hwnd, idx) {
                Ok(w) => {
                    if engine.is_none() {
                        match UiaEngine::new() {
                            Ok(e) => *engine = Some(e),
                            Err(msg) => {
                                return json!({ "ok": false, "action": action, "error_code": "uia_init_failed", "message": msg });
                            }
                        }
                    }
                    engine.as_mut().unwrap().get_window_state(
                        &w,
                        csid,
                        include_text,
                        skeleton,
                        root_eid,
                        disable_diffing,
                        tree_shown_to_model,
                    )
                }
                Err(msg) => {
                    let code = msg.split(':').next().unwrap_or("window_not_found");
                    json!({ "ok": false, "error_code": code, "outcome": "not_executed", "message": msg })
                }
            }
        }
        "click" => {
            let app = get_str(req, "app");
            let hwnd = get_i64(req, "hwnd");
            let idx = get_i64(req, "window_index").unwrap_or(0).max(0) as usize;
            let csid = get_str(req, "control_session_id").unwrap_or("");
            let snap_id = get_str(req, "snapshot_id");
            let elem_idx = get_i64(req, "element")
                .or_else(|| get_i64(req, "element_index"))
                .map(|v| v as i32);
            let elem_id = get_str(req, "element_id");
            let button = get_str(req, "button").unwrap_or("left");
            let click_count = get_i64(req, "click_count").unwrap_or(1).clamp(1, 3) as u32;
            let dispatch_mode = get_str(req, "dispatch").unwrap_or("background");
            let timeout = clamp_activation_timeout(req);
            match win32::resolve_target_window(app, hwnd, idx) {
                Ok(w) => {
                    if engine.is_none() {
                        match UiaEngine::new() {
                            Ok(e) => *engine = Some(e),
                            Err(msg) => {
                                return json!({ "ok": false, "action": action, "error_code": "uia_init_failed", "message": msg });
                            }
                        }
                    }
                    engine.as_mut().unwrap().click_element(
                        &w,
                        csid,
                        snap_id,
                        elem_idx,
                        elem_id,
                        button,
                        click_count,
                        dispatch_mode,
                        timeout,
                    )
                }
                Err(msg) => {
                    let code = msg.split(':').next().unwrap_or("window_not_found");
                    json!({ "ok": false, "error_code": code, "outcome": "not_executed", "message": msg })
                }
            }
        }
        "perform_secondary_action" => {
            let app = get_str(req, "app");
            let hwnd = get_i64(req, "hwnd");
            let idx = get_i64(req, "window_index").unwrap_or(0).max(0) as usize;
            let csid = get_str(req, "control_session_id").unwrap_or("");
            let snap_id = get_str(req, "snapshot_id");
            let elem_idx = get_i64(req, "element")
                .or_else(|| get_i64(req, "element_index"))
                .map(|v| v as i32);
            let elem_id = get_str(req, "element_id");
            let sec = get_str(req, "secondary_action")
                .or_else(|| get_str(req, "perform"))
                .unwrap_or("");
            match win32::resolve_target_window(app, hwnd, idx) {
                Ok(w) => {
                    if engine.is_none() {
                        match UiaEngine::new() {
                            Ok(e) => *engine = Some(e),
                            Err(msg) => {
                                return json!({ "ok": false, "action": action, "error_code": "uia_init_failed", "message": msg });
                            }
                        }
                    }
                    engine
                        .as_mut()
                        .unwrap()
                        .perform_secondary_action(&w, csid, snap_id, elem_idx, elem_id, sec)
                }
                Err(msg) => {
                    let code = msg.split(':').next().unwrap_or("window_not_found");
                    json!({ "ok": false, "error_code": code, "outcome": "not_executed", "message": msg })
                }
            }
        }
        "set_value" => {
            let app = get_str(req, "app");
            let hwnd = get_i64(req, "hwnd");
            let idx = get_i64(req, "window_index").unwrap_or(0).max(0) as usize;
            let csid = get_str(req, "control_session_id").unwrap_or("");
            let snap_id = get_str(req, "snapshot_id");
            let elem_idx = get_i64(req, "element")
                .or_else(|| get_i64(req, "element_index"))
                .map(|v| v as i32);
            let elem_id = get_str(req, "element_id");
            let value = get_str(req, "value").unwrap_or("");
            match win32::resolve_target_window(app, hwnd, idx) {
                Ok(w) => {
                    if engine.is_none() {
                        match UiaEngine::new() {
                            Ok(e) => *engine = Some(e),
                            Err(msg) => {
                                return json!({ "ok": false, "action": action, "error_code": "uia_init_failed", "message": msg });
                            }
                        }
                    }
                    engine
                        .as_mut()
                        .unwrap()
                        .set_value(&w, csid, snap_id, elem_idx, elem_id, value)
                }
                Err(msg) => {
                    let code = msg.split(':').next().unwrap_or("window_not_found");
                    json!({ "ok": false, "error_code": code, "outcome": "not_executed", "message": msg })
                }
            }
        }
        "clear_snapshot" => {
            if let Some(e) = engine.as_mut() {
                e.clear_snapshot();
            }
            json!({ "ok": true })
        }
        "owns_snapshot" => {
            let sid = get_str(req, "snapshot_id").unwrap_or("");
            let owns = engine
                .as_ref()
                .map(|e| e.owns_snapshot(sid))
                .unwrap_or(false);
            json!({ "ok": true, "owns": owns })
        }
        "stop" => {
            if let Some(e) = engine.as_mut() {
                e.clear_all_history();
            }
            json!({ "ok": true, "message": "Native helper stopped cleanly" })
        }
        _ => json!({
            "ok": false,
            "error_code": "unsupported_native_action",
            "outcome": "not_executed",
            "message": format!("Action '{action}' is not handled by native helper")
        }),
    };

    if let Some(obj) = reply.as_object_mut() {
        obj.entry("action").or_insert_with(|| json!(action));
        if let Some(id) = req.get("id") {
            obj.insert("id".to_string(), id.clone());
        }
    }
    reply
}

fn spawn_parent_watchdog(parent_pid: u32) {
    if parent_pid == 0 {
        return;
    }
    std::thread::spawn(move || unsafe {
        use windows::Win32::Foundation::CloseHandle;
        use windows::Win32::System::Threading::{
            OpenProcess, WaitForSingleObject, INFINITE, PROCESS_SYNCHRONIZE,
        };
        match OpenProcess(PROCESS_SYNCHRONIZE, false, parent_pid) {
            Ok(handle) => {
                let _ = WaitForSingleObject(handle, INFINITE);
                let _ = CloseHandle(handle);
                std::process::exit(0);
            }
            Err(_) => {
                // Parent process is already gone; exit immediately to avoid zombies.
                std::process::exit(0);
            }
        }
    });
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let is_server = args.iter().any(|a| a == "--server" || a == "-Server");
    let mut parent_pid: Option<u32> = None;
    for i in 1..args.len() {
        if (args[i] == "--parent-pid" || args[i] == "-ParentPid") && i + 1 < args.len() {
            if let Ok(pid) = args[i + 1].parse::<u32>() {
                parent_pid = Some(pid);
            }
        }
    }

    let mut engine: Option<UiaEngine> = None;

    if is_server {
        if let Some(ppid) = parent_pid {
            spawn_parent_watchdog(ppid);
        }
        spawn_emergency_stop_hook();
        let stdin = io::stdin();
        let stdout = io::stdout();
        let mut out = io::BufWriter::new(stdout.lock());
        for line in stdin.lock().lines() {
            let Ok(text) = line else { break };
            let trimmed = text.trim();
            if trimmed.is_empty() {
                continue;
            }
            let reply = match serde_json::from_str::<Value>(trimmed) {
                Ok(req) if req.get("action").and_then(|a| a.as_str()).is_some() => {
                    dispatch(&mut engine, &req)
                }
                _ => json!({ "id": 0, "ok": false, "action": "", "message": "invalid request" }),
            };
            let _ = serde_json::to_writer(&mut out, &reply);
            let _ = out.write_all(b"\n");
            let _ = out.flush();
        }
        return;
    }

    // One-shot CLI mode: --action <name> [--payload <json>]
    let mut action = String::new();
    let mut payload_str = String::new();
    let mut i = 1;
    while i < args.len() {
        match args[i].as_str() {
            "--action" | "-Action" if i + 1 < args.len() => {
                action = args[i + 1].clone();
                i += 2;
            }
            "--payload" | "-PayloadJson" if i + 1 < args.len() => {
                payload_str = args[i + 1].clone();
                i += 2;
            }
            _ => i += 1,
        }
    }
    let mut req = if !payload_str.is_empty() {
        serde_json::from_str::<Value>(&payload_str).unwrap_or_else(|_| json!({}))
    } else {
        json!({})
    };
    if !action.is_empty() {
        if let Some(obj) = req.as_object_mut() {
            obj.insert("action".to_string(), json!(action));
        }
    }
    let reply = dispatch(&mut engine, &req);
    println!("{}", serde_json::to_string(&reply).unwrap_or_default());
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn double_esc_emergency_stop_state_machine() {
        EMERGENCY_STOP.store(false, Ordering::SeqCst);
        ESC_HELD.store(false, Ordering::SeqCst);
        LAST_ESC_DOWN_MS.store(0, Ordering::SeqCst);

        // Self-tagged Esc must be ignored
        record_esc_key_event(0x0100, 0x1B, input::WIN_PILOT_SELF_TAG, 100);
        record_esc_key_event(0x0101, 0x1B, input::WIN_PILOT_SELF_TAG, 150);
        record_esc_key_event(0x0100, 0x1B, input::WIN_PILOT_SELF_TAG, 200);
        assert!(!EMERGENCY_STOP.load(Ordering::SeqCst));

        // Single Esc + held key-repeat without key-up must not trigger
        record_esc_key_event(0x0100, 0x1B, 0, 1000);
        record_esc_key_event(0x0100, 0x1B, 0, 1100);
        record_esc_key_event(0x0101, 0x1B, 0, 1150);
        assert!(!EMERGENCY_STOP.load(Ordering::SeqCst));

        // Second distinct Esc within 450ms must trigger emergency_stop
        record_esc_key_event(0x0100, 0x1B, 0, 1250);
        record_esc_key_event(0x0101, 0x1B, 0, 1280);
        assert!(EMERGENCY_STOP.load(Ordering::SeqCst));

        // Reset
        EMERGENCY_STOP.store(false, Ordering::SeqCst);
        ESC_HELD.store(false, Ordering::SeqCst);
        LAST_ESC_DOWN_MS.store(0, Ordering::SeqCst);
    }
}
