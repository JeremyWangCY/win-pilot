use crate::win32::WindowInfo;
use serde_json::{json, Value};
use std::fs::{self, File};
use std::io::BufWriter;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};
use windows::Win32::Foundation::HWND;
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, RedrawWindow,
    ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS, RDW_ALLCHILDREN,
    RDW_ERASE, RDW_FRAME, RDW_INVALIDATE, RDW_UPDATENOW, SRCCOPY,
};
use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};
use windows::Win32::UI::WindowsAndMessaging::{
    GetSystemMetrics, IsIconic, SM_CXSCREEN, SM_CYSCREEN,
};

static SHOT_COUNTER: AtomicU64 = AtomicU64::new(1);

fn temp_shot_path(prefix: &str) -> PathBuf {
    let dir = std::env::temp_dir().join("win-pilot");
    let _ = fs::create_dir_all(&dir);
    let ts = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let seq = SHOT_COUNTER.fetch_add(1, Ordering::Relaxed);
    dir.join(format!("{prefix}-{ts}-{seq}.png"))
}

fn is_blank_bgra(buf: &[u8]) -> bool {
    if buf.len() < 16 {
        return true;
    }
    let step = (buf.len() / 4 / 200).max(1) * 4;
    let first = &buf[0..3];
    for chunk in buf.chunks_exact(step) {
        if &chunk[0..3] != first {
            return false;
        }
    }
    first[0] == 0 && first[1] == 0 && first[2] == 0
}

fn save_bgra_png(path: &PathBuf, w: u32, h: u32, bgra: &[u8]) -> Result<(), String> {
    let mut rgba = vec![0u8; (w as usize) * (h as usize) * 4];
    for (src, dst) in bgra.chunks_exact(4).zip(rgba.chunks_exact_mut(4)) {
        dst[0] = src[2];
        dst[1] = src[1];
        dst[2] = src[0];
        dst[3] = 255;
    }
    let file = File::create(path).map_err(|e| format!("png_create_failed: {e}"))?;
    let mut encoder = png::Encoder::new(BufWriter::new(file), w, h);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder
        .write_header()
        .map_err(|e| format!("png_header_failed: {e}"))?;
    writer
        .write_image_data(&rgba)
        .map_err(|e| format!("png_write_failed: {e}"))
}

pub fn capture_window(win: &WindowInfo) -> Value {
    let hwnd = HWND(win.hwnd as *mut _);
    let w = win.rect.width.max(1) as u32;
    let h = win.rect.height.max(1) as u32;
    let minimized = unsafe { IsIconic(hwnd).as_bool() };
    let path = temp_shot_path("shot");
    let shot_id = format!(
        "rs-shot-{}-{}",
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0),
        SHOT_COUNTER.fetch_add(1, Ordering::Relaxed)
    );

    unsafe {
        let _ = RedrawWindow(
            hwnd,
            None,
            None,
            RDW_INVALIDATE | RDW_ERASE | RDW_ALLCHILDREN | RDW_UPDATENOW | RDW_FRAME,
        );
        let screen_dc = GetDC(HWND::default());
        let mem_dc = CreateCompatibleDC(screen_dc);
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w as i32,
                biHeight: -(h as i32), // top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut std::ffi::c_void = std::ptr::null_mut();
        let dib = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0);
        let mut ok = false;
        let mut saved_err: Option<String> = None;
        if let Ok(hbmp) = dib {
            if !bits.is_null() {
                let old = SelectObject(mem_dc, hbmp);
                let slice = std::slice::from_raw_parts(bits as *const u8, (w as usize) * (h as usize) * 4);
                for flag in [2u32, 0u32, 3u32] {
                    if PrintWindow(hwnd, mem_dc, PRINT_WINDOW_FLAGS(flag)).as_bool()
                        && !is_blank_bgra(slice)
                    {
                        match save_bgra_png(&path, w, h, slice) {
                            Ok(()) => {
                                ok = true;
                                break;
                            }
                            Err(e) => saved_err = Some(e),
                        }
                    }
                }
                let _ = SelectObject(mem_dc, old);
            }
            let _ = DeleteObject(hbmp);
        }
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(HWND::default(), screen_dc);

        if ok {
            let mut shot = json!({
                "path": path.to_string_lossy(),
                "screenshot_id": shot_id,
                "width": w,
                "height": h,
                "scale": 1,
                "window_rect": { "x": win.rect.x, "y": win.rect.y },
                "method": "print_window",
                "stale_frame": false
            });
            if minimized {
                shot["error"] = json!("window_minimized; screenshot is blank");
            }
            shot
        } else {
            json!({
                "path": Value::Null,
                "width": w,
                "height": h,
                "scale": 1,
                "window_rect": { "x": win.rect.x, "y": win.rect.y },
                "error": saved_err.unwrap_or_else(|| "screenshot_black: PrintWindow produced no frame".to_string())
            })
        }
    }
}

pub fn capture_screen() -> Value {
    unsafe {
        let w = GetSystemMetrics(SM_CXSCREEN).max(1) as u32;
        let h = GetSystemMetrics(SM_CYSCREEN).max(1) as u32;
        let path = temp_shot_path("screen");
        let shot_id = format!(
            "rs-screen-{}",
            SHOT_COUNTER.fetch_add(1, Ordering::Relaxed)
        );
        let screen_dc = GetDC(HWND::default());
        let mem_dc = CreateCompatibleDC(screen_dc);
        let bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w as i32,
                biHeight: -(h as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits: *mut std::ffi::c_void = std::ptr::null_mut();
        let dib = CreateDIBSection(mem_dc, &bmi, DIB_RGB_COLORS, &mut bits, None, 0);
        let mut ok = false;
        if let Ok(hbmp) = dib {
            if !bits.is_null() {
                let old = SelectObject(mem_dc, hbmp);
                if BitBlt(mem_dc, 0, 0, w as i32, h as i32, screen_dc, 0, 0, SRCCOPY).is_ok() {
                    let slice =
                        std::slice::from_raw_parts(bits as *const u8, (w as usize) * (h as usize) * 4);
                    ok = save_bgra_png(&path, w, h, slice).is_ok();
                }
                let _ = SelectObject(mem_dc, old);
            }
            let _ = DeleteObject(hbmp);
        }
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(HWND::default(), screen_dc);
        if ok {
            json!({
                "ok": true,
                "engine": "rust_native",
                "path": path.to_string_lossy(),
                "screenshot_id": shot_id,
                "width": w,
                "height": h,
                "method": "bitblt",
                "message": format!("Captured screen {w}x{h}")
            })
        } else {
            json!({
                "ok": false,
                "error_code": "screenshot_failed",
                "outcome": "unknown",
                "message": "BitBlt screen capture failed"
            })
        }
    }
}
