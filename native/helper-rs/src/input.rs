use crate::win32::{activate_window, WindowInfo};
use serde_json::{json, Value};
use std::ffi::OsString;
use std::os::windows::ffi::OsStringExt;
use windows::Win32::Foundation::{HANDLE, HGLOBAL, HWND, LPARAM, POINT, WPARAM};
use windows::Win32::Graphics::Gdi::ScreenToClient;
use windows::Win32::System::DataExchange::{
    CloseClipboard, EmptyClipboard, GetClipboardData, OpenClipboard, SetClipboardData,
};
use windows::Win32::System::Memory::{GlobalAlloc, GlobalLock, GlobalUnlock, GMEM_MOVEABLE};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL,
    MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP,
    MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP, MOUSEEVENTF_VIRTUALDESK,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, VIRTUAL_KEY, VK_ADD, VK_BACK, VK_CONTROL, VK_DELETE, VK_DIVIDE,
    VK_DOWN, VK_END, VK_ESCAPE, VK_F1, VK_F10, VK_F11, VK_F12, VK_F2, VK_F3, VK_F4, VK_F5, VK_F6,
    VK_F7, VK_F8, VK_F9, VK_HOME, VK_INSERT, VK_LEFT, VK_LWIN, VK_MENU, VK_MULTIPLY, VK_NEXT,
    VK_PRIOR, VK_RETURN, VK_RIGHT, VK_SHIFT, VK_SPACE, VK_SUBTRACT, VK_TAB, VK_UP,
};
use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, PostMessageW, SM_CXVIRTUALSCREEN, SM_CYVIRTUALSCREEN, SM_XVIRTUALSCREEN,
    SM_YVIRTUALSCREEN, WM_CHAR, WM_KEYDOWN, WM_KEYUP, WM_LBUTTONDOWN, WM_LBUTTONUP,
    WM_MBUTTONDOWN, WM_MBUTTONUP, WM_MOUSEWHEEL, WM_RBUTTONDOWN, WM_RBUTTONUP,
};

const CF_UNICODETEXT: u32 = 13;
/// Must match WinPilotInputMonitor.SelfTag in native/helper/input-interruption.cs
/// ("WPIN") so the PowerShell low-level input monitor never misclassifies Rust
/// SendInput events as human user input (which would falsely trip observation_required).
pub const WIN_PILOT_SELF_TAG: usize = 0x5750_494E;

pub fn read_clipboard() -> Value {
    unsafe {
        if OpenClipboard(HWND::default()).is_err() {
            return json!({
                "ok": false,
                "error_code": "clipboard_unavailable",
                "outcome": "not_executed",
                "message": "clipboard_unavailable: could not open Windows clipboard"
            });
        }
        let mut text = String::new();
        if let Ok(handle) = GetClipboardData(CF_UNICODETEXT) {
            let ptr = GlobalLock(HGLOBAL(handle.0 as *mut _)) as *const u16;
            if !ptr.is_null() {
                let mut len = 0usize;
                while *ptr.add(len) != 0 {
                    len += 1;
                }
                let slice = std::slice::from_raw_parts(ptr, len);
                text = OsString::from_wide(slice).to_string_lossy().into_owned();
                let _ = GlobalUnlock(HGLOBAL(handle.0 as *mut _));
            }
        }
        let _ = CloseClipboard();
        let count = text.chars().count();
        json!({
            "ok": true,
            "engine": "rust_native",
            "text": text,
            "length": count,
            "message": format!("Read {count} character(s) from clipboard")
        })
    }
}

#[allow(dead_code)]
pub fn set_clipboard_text(text: &str) -> Result<(), String> {
    unsafe {
        OpenClipboard(HWND::default())
            .map_err(|_| "clipboard_unavailable: could not open clipboard".to_string())?;
        let _ = EmptyClipboard();
        let wide: Vec<u16> = text.encode_utf16().chain(std::iter::once(0)).collect();
        let bytes = wide.len() * 2;
        let hmem = GlobalAlloc(GMEM_MOVEABLE, bytes).map_err(|e| {
            let _ = CloseClipboard();
            format!("clipboard_unavailable: GlobalAlloc failed: {e}")
        })?;
        let dst = GlobalLock(hmem) as *mut u16;
        if dst.is_null() {
            let _ = CloseClipboard();
            return Err("clipboard_unavailable: GlobalLock failed".to_string());
        }
        std::ptr::copy_nonoverlapping(wide.as_ptr(), dst, wide.len());
        let _ = GlobalUnlock(hmem);
        if SetClipboardData(CF_UNICODETEXT, HANDLE(hmem.0)).is_err() {
            let _ = CloseClipboard();
            return Err("clipboard_unavailable: SetClipboardData failed".to_string());
        }
        let _ = CloseClipboard();
        Ok(())
    }
}

fn key_to_vk(key: &str) -> Option<VIRTUAL_KEY> {
    let k = key.trim().to_lowercase();
    match k.as_str() {
        "enter" | "return" => Some(VK_RETURN),
        "tab" => Some(VK_TAB),
        "esc" | "escape" => Some(VK_ESCAPE),
        "space" | " " => Some(VK_SPACE),
        "backspace" | "back" => Some(VK_BACK),
        "delete" | "del" => Some(VK_DELETE),
        "insert" | "ins" => Some(VK_INSERT),
        "home" => Some(VK_HOME),
        "end" => Some(VK_END),
        "pageup" | "pgup" | "prior" => Some(VK_PRIOR),
        "pagedown" | "pgdn" | "next" => Some(VK_NEXT),
        "up" | "arrowup" => Some(VK_UP),
        "down" | "arrowdown" => Some(VK_DOWN),
        "left" | "arrowleft" => Some(VK_LEFT),
        "right" | "arrowright" => Some(VK_RIGHT),
        "ctrl" | "control" => Some(VK_CONTROL),
        "shift" => Some(VK_SHIFT),
        "alt" | "menu" => Some(VK_MENU),
        "win" | "meta" | "super" | "cmd" => Some(VK_LWIN),
        "f1" => Some(VK_F1),
        "f2" => Some(VK_F2),
        "f3" => Some(VK_F3),
        "f4" => Some(VK_F4),
        "f5" => Some(VK_F5),
        "f6" => Some(VK_F6),
        "f7" => Some(VK_F7),
        "f8" => Some(VK_F8),
        "f9" => Some(VK_F9),
        "f10" => Some(VK_F10),
        "f11" => Some(VK_F11),
        "f12" => Some(VK_F12),
        "*" | "multiply" | "numpad_multiply" | "numpadmultiply" => Some(VK_MULTIPLY),
        "+" | "add" | "numpad_add" | "numpadadd" => Some(VK_ADD),
        "-" | "subtract" | "numpad_subtract" | "numpadsubtract" => Some(VK_SUBTRACT),
        "/" | "divide" | "numpad_divide" | "numpaddivide" => Some(VK_DIVIDE),
        s if s.len() == 1 => {
            let ch = s.chars().next().unwrap();
            if ch.is_ascii_alphanumeric() {
                Some(VIRTUAL_KEY(ch.to_ascii_uppercase() as u16))
            } else {
                None
            }
        }
        _ => None,
    }
}

fn mk_vk(vk: VIRTUAL_KEY, keyup: bool) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: vk,
                wScan: 0,
                dwFlags: if keyup {
                    KEYEVENTF_KEYUP
                } else {
                    KEYBD_EVENT_FLAGS(0)
                },
                time: 0,
                dwExtraInfo: WIN_PILOT_SELF_TAG,
            },
        },
    }
}

pub fn press_key(
    win: Option<&WindowInfo>,
    key: &str,
    modifiers: &str,
    dispatch: &str,
    activation_timeout_ms: u64,
) -> Value {
    let Some(vk) = key_to_vk(key) else {
        return json!({
            "ok": false,
            "error_code": "unsupported_native_action",
            "outcome": "not_executed",
            "message": format!("unsupported key '{key}' in native fast path")
        });
    };
    let mods: Vec<VIRTUAL_KEY> = modifiers
        .split(|c| c == ',' || c == '+')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .filter_map(key_to_vk)
        .collect();
    let chord_label = if modifiers.trim().is_empty() {
        key.to_string()
    } else {
        format!("{}+{key}", modifiers.trim())
    };

    if dispatch == "background" {
        let Some(w) = win else {
            return json!({
                "ok": false,
                "error_code": "target_required",
                "outcome": "not_executed",
                "message": "target_required: background key requires app or hwnd"
            });
        };
        if !mods.is_empty() {
            // Modifier chords in background are app-dependent; delegate to PS helper
            return json!({
                "ok": false,
                "error_code": "unsupported_native_action",
                "outcome": "not_executed",
                "message": "background modifier chord delegated"
            });
        }
        let hwnd = HWND(w.hwnd as *mut _);
        unsafe {
            let _ = PostMessageW(hwnd, WM_KEYDOWN, WPARAM(vk.0 as usize), LPARAM(0));
            let _ = PostMessageW(hwnd, WM_KEYUP, WPARAM(vk.0 as usize), LPARAM(0));
        }
        return json!({
            "ok": true,
            "engine": "rust_native",
            "method": "wm_key",
            "key": key,
            "outcome": "dispatched",
            "needs_observation": true,
            "message": format!("Sent {chord_label} (wm_key) to hwnd {}", w.hwnd)
        });
    }

    if let Some(w) = win {
        let act = activate_window(w, activation_timeout_ms);
        if act["ok"] != Value::Bool(true) {
            return act;
        }
    }
    let mut seq = Vec::with_capacity(mods.len() * 2 + 2);
    for &m in &mods {
        seq.push(mk_vk(m, false));
    }
    seq.push(mk_vk(vk, false));
    seq.push(mk_vk(vk, true));
    for &m in mods.iter().rev() {
        seq.push(mk_vk(m, true));
    }
    let sent = unsafe { SendInput(&seq, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != seq.len() {
        return json!({
            "ok": false,
            "error_code": "input_dispatch_failed",
            "outcome": "unknown",
            "message": "SendInput did not deliver the complete key sequence"
        });
    }
    let mut out = json!({
        "ok": true,
        "engine": "rust_native",
        "method": "send_input",
        "key": key,
        "outcome": "dispatched",
        "needs_observation": true,
        "message": format!("Pressed {chord_label}")
    });
    if !modifiers.trim().is_empty() {
        out["modifiers"] = json!(modifiers.trim());
    }
    out
}

pub fn type_text(
    win: Option<&WindowInfo>,
    text: &str,
    dispatch: &str,
    activation_timeout_ms: u64,
) -> Value {
    if dispatch == "background" {
        let Some(w) = win else {
            return json!({
                "ok": false,
                "error_code": "target_required",
                "outcome": "not_executed",
                "message": "target_required: background type_text requires app or hwnd"
            });
        };
        let hwnd = HWND(w.hwnd as *mut _);
        for code in text.encode_utf16() {
            unsafe {
                let _ = PostMessageW(hwnd, WM_CHAR, WPARAM(code as usize), LPARAM(0));
            }
        }
        return json!({
            "ok": true,
            "engine": "rust_native",
            "method": "wm_char",
            "length": text.chars().count(),
            "outcome": "dispatched",
            "needs_observation": true,
            "message": format!("Typed {} character(s) via WM_CHAR to hwnd {}", text.chars().count(), w.hwnd)
        });
    }

    if let Some(w) = win {
        let act = activate_window(w, activation_timeout_ms);
        if act["ok"] != Value::Bool(true) {
            return act;
        }
    }
    let units: Vec<u16> = text.encode_utf16().collect();
    if units.is_empty() {
        return json!({ "ok": true, "engine": "rust_native", "method": "send_input", "length": 0, "message": "Typed 0 characters" });
    }
    let mut seq = Vec::with_capacity(units.len() * 2);
    for u in units {
        seq.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: u,
                    dwFlags: KEYEVENTF_UNICODE,
                    time: 0,
                    dwExtraInfo: WIN_PILOT_SELF_TAG,
                },
            },
        });
        seq.push(INPUT {
            r#type: INPUT_KEYBOARD,
            Anonymous: INPUT_0 {
                ki: KEYBDINPUT {
                    wVk: VIRTUAL_KEY(0),
                    wScan: u,
                    dwFlags: KEYEVENTF_UNICODE | KEYEVENTF_KEYUP,
                    time: 0,
                    dwExtraInfo: WIN_PILOT_SELF_TAG,
                },
            },
        });
    }
    let sent = unsafe { SendInput(&seq, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != seq.len() {
        return json!({
            "ok": false,
            "error_code": "input_dispatch_failed",
            "outcome": "unknown",
            "message": "SendInput did not deliver the complete text sequence"
        });
    }
    json!({
        "ok": true,
        "engine": "rust_native",
        "method": "send_input",
        "length": text.chars().count(),
        "outcome": "dispatched",
        "needs_observation": true,
        "message": format!("Typed {} character(s)", text.chars().count())
    })
}

fn screen_to_abs(x: i32, y: i32) -> (i32, i32) {
    unsafe {
        let left = GetSystemMetrics(SM_XVIRTUALSCREEN);
        let top = GetSystemMetrics(SM_YVIRTUALSCREEN);
        let w = GetSystemMetrics(SM_CXVIRTUALSCREEN).max(1);
        let h = GetSystemMetrics(SM_CYVIRTUALSCREEN).max(1);
        let dx = (((x - left) as f64 + 0.5) * 65536.0 / (w as f64)).clamp(0.0, 65535.0) as i32;
        let dy = (((y - top) as f64 + 0.5) * 65536.0 / (h as f64)).clamp(0.0, 65535.0) as i32;
        (dx, dy)
    }
}

pub fn click_point(
    win: Option<&WindowInfo>,
    sx: i32,
    sy: i32,
    button: &str,
    click_count: u32,
    dispatch: &str,
    activation_timeout_ms: u64,
) -> Value {
    let count = click_count.clamp(1, 3);
    if dispatch == "background" {
        let Some(w) = win else {
            return json!({
                "ok": false,
                "error_code": "target_required",
                "outcome": "not_executed",
                "message": "target_required: background click requires app or hwnd"
            });
        };
        let hwnd = HWND(w.hwnd as *mut _);
        let mut pt = POINT { x: sx, y: sy };
        unsafe {
            let _ = ScreenToClient(hwnd, &mut pt);
        }
        let lparam = LPARAM(((pt.y & 0xFFFF) << 16 | (pt.x & 0xFFFF)) as isize);
        let (down, up) = match button {
            "right" => (WM_RBUTTONDOWN, WM_RBUTTONUP),
            "middle" => (WM_MBUTTONDOWN, WM_MBUTTONUP),
            _ => (WM_LBUTTONDOWN, WM_LBUTTONUP),
        };
        for _ in 0..count {
            unsafe {
                let _ = PostMessageW(hwnd, down, WPARAM(1), lparam);
                let _ = PostMessageW(hwnd, up, WPARAM(0), lparam);
            }
        }
        return json!({
            "ok": true,
            "engine": "rust_native",
            "method": "wm_message",
            "button": button,
            "click_count": count,
            "clicked": { "x": sx, "y": sy },
            "outcome": "dispatched",
            "needs_observation": true,
            "message": format!("Background {button} click x{count} sent to hwnd {} at ({sx}, {sy})", w.hwnd)
        });
    }

    if let Some(w) = win {
        let act = activate_window(w, activation_timeout_ms);
        if act["ok"] != Value::Bool(true) {
            return act;
        }
    }
    let (dx, dy) = screen_to_abs(sx, sy);
    let (down_flag, up_flag) = match button {
        "right" => (MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP),
        "middle" => (MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP),
        _ => (MOUSEEVENTF_LEFTDOWN, MOUSEEVENTF_LEFTUP),
    };
    let mut seq = Vec::with_capacity(1 + count as usize * 2);
    seq.push(INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 {
            mi: MOUSEINPUT {
                dx,
                dy,
                mouseData: 0,
                dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                time: 0,
                dwExtraInfo: WIN_PILOT_SELF_TAG,
            },
        },
    });
    for _ in 0..count {
        seq.push(INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: 0,
                    dwFlags: down_flag,
                    time: 0,
                    dwExtraInfo: WIN_PILOT_SELF_TAG,
                },
            },
        });
        seq.push(INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: 0,
                    dwFlags: up_flag,
                    time: 0,
                    dwExtraInfo: WIN_PILOT_SELF_TAG,
                },
            },
        });
    }
    let sent = unsafe { SendInput(&seq, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != seq.len() {
        return json!({
            "ok": false,
            "error_code": "input_dispatch_failed",
            "outcome": "unknown",
            "message": "SendInput did not deliver the complete mouse click sequence"
        });
    }
    json!({
        "ok": true,
        "engine": "rust_native",
        "method": "send_input",
        "button": button,
        "click_count": count,
        "clicked": { "x": sx, "y": sy },
        "outcome": "dispatched",
        "needs_observation": true,
        "message": format!("{button} click x{count} at screen ({sx}, {sy})")
    })
}

pub fn scroll(
    win: Option<&WindowInfo>,
    sx: i32,
    sy: i32,
    direction: &str,
    amount: i32,
    dispatch: &str,
    activation_timeout_ms: u64,
) -> Value {
    let notches = amount.max(1);
    let horizontal = matches!(direction, "left" | "right");
    let delta: i32 = match direction {
        "up" | "right" => 120 * notches,
        _ => -120 * notches,
    };
    if dispatch == "background" && !horizontal {
        let Some(w) = win else {
            return json!({
                "ok": false,
                "error_code": "target_required",
                "outcome": "not_executed",
                "message": "target_required: background scroll requires app or hwnd"
            });
        };
        let hwnd = HWND(w.hwnd as *mut _);
        let wparam = WPARAM((delta as i16 as u16 as usize) << 16);
        let lparam = LPARAM(((sy & 0xFFFF) << 16 | (sx & 0xFFFF)) as isize);
        unsafe {
            let _ = PostMessageW(hwnd, WM_MOUSEWHEEL, wparam, lparam);
        }
        return json!({
            "ok": true,
            "engine": "rust_native",
            "method": "wm_mousewheel",
            "direction": direction,
            "amount": notches,
            "outcome": "dispatched",
            "needs_observation": true,
            "message": format!("Scrolled {direction} ({notches}) in background on hwnd {}", w.hwnd)
        });
    }
    if let Some(w) = win {
        let act = activate_window(w, activation_timeout_ms);
        if act["ok"] != Value::Bool(true) {
            return act;
        }
    }
    let (dx, dy) = screen_to_abs(sx, sy);
    let seq = [
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx,
                    dy,
                    mouseData: 0,
                    dwFlags: MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE | MOUSEEVENTF_VIRTUALDESK,
                    time: 0,
                    dwExtraInfo: WIN_PILOT_SELF_TAG,
                },
            },
        },
        INPUT {
            r#type: INPUT_MOUSE,
            Anonymous: INPUT_0 {
                mi: MOUSEINPUT {
                    dx: 0,
                    dy: 0,
                    mouseData: delta as u32,
                    dwFlags: if horizontal {
                        MOUSEEVENTF_HWHEEL
                    } else {
                        MOUSEEVENTF_WHEEL
                    },
                    time: 0,
                    dwExtraInfo: WIN_PILOT_SELF_TAG,
                },
            },
        },
    ];
    let _ = unsafe { SendInput(&seq, std::mem::size_of::<INPUT>() as i32) };
    json!({
        "ok": true,
        "engine": "rust_native",
        "method": "send_input",
        "direction": direction,
        "amount": notches,
        "outcome": "dispatched",
        "needs_observation": true,
        "message": format!("Scrolled {direction} ({notches}) at ({sx}, {sy})")
    })
}
