use crate::win32::{get_dwm_rect, WinRect, WindowInfo};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Instant, SystemTime, UNIX_EPOCH};
use windows::core::{BSTR, Interface};
use windows::Win32::Foundation::HWND;
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED,
};
use windows::Win32::System::Ole::SafeArrayDestroy;
use windows::Win32::UI::Accessibility::{
    CUIAutomation, IUIAutomation, IUIAutomationCacheRequest, IUIAutomationElement,
    IUIAutomationExpandCollapsePattern, IUIAutomationInvokePattern, IUIAutomationScrollPattern,
    IUIAutomationSelectionItemPattern, IUIAutomationTogglePattern, IUIAutomationValuePattern,
    ScrollAmount_LargeDecrement, ScrollAmount_LargeIncrement, ScrollAmount_NoAmount,
    TreeScope_Descendants, TreeScope_Element, UIA_AutomationIdPropertyId,
    UIA_BoundingRectanglePropertyId, UIA_ControlTypePropertyId, UIA_ExpandCollapsePatternId,
    UIA_InvokePatternId, UIA_IsEnabledPropertyId, UIA_IsExpandCollapsePatternAvailablePropertyId,
    UIA_IsInvokePatternAvailablePropertyId, UIA_IsOffscreenPropertyId,
    UIA_IsScrollPatternAvailablePropertyId, UIA_IsSelectionItemPatternAvailablePropertyId,
    UIA_IsTogglePatternAvailablePropertyId, UIA_IsValuePatternAvailablePropertyId,
    UIA_NamePropertyId, UIA_NativeWindowHandlePropertyId, UIA_ProcessIdPropertyId,
    UIA_RuntimeIdPropertyId, UIA_ScrollPatternId, UIA_SelectionItemIsSelectedPropertyId,
    UIA_SelectionItemPatternId, UIA_TogglePatternId, UIA_ValueIsReadOnlyPropertyId,
    UIA_ValuePatternId, UIA_ValueValuePropertyId,
};

const MAX_ELEMENTS: usize = 250;
const SNAPSHOT_TTL_SECS: u64 = 300;
static SNAP_COUNTER: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Debug, PartialEq, Eq)]
struct ElementIdentity {
    name: String,
    automation_id: String,
    rect: (i32, i32, i32, i32),
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct ElemDiffEntry {
    index: i32,
    role: String,
    name: String,
    value: String,
    automation_id: String,
    enabled: bool,
    offscreen: bool,
    invokable: bool,
    selected: bool,
    available_actions: String,
    native_window_handle: isize,
    rect: (i32, i32, i32, i32),
    line: String,
}

struct WindowIndexState {
    next_index: i32,
    id_to_index: HashMap<String, i32>,
}

struct AccessibilityBaseline {
    revision: u64,
    items: HashMap<String, ElemDiffEntry>,
}

struct CachedSnapshot {
    id: String,
    control_session_id: String,
    hwnd: isize,
    pid: u32,
    created: Instant,
    rect: WinRect,
    by_index: HashMap<i32, IUIAutomationElement>,
    identities: HashMap<i32, ElementIdentity>,
    by_id: HashMap<String, IUIAutomationElement>,
}

pub struct UiaEngine {
    uia: IUIAutomation,
    cache_req: IUIAutomationCacheRequest,
    snapshot: Option<CachedSnapshot>,
    accessibility_revision: u64,
    index_history: HashMap<String, WindowIndexState>,
    diff_history: HashMap<String, AccessibilityBaseline>,
}

impl UiaEngine {
    pub fn new() -> Result<Self, String> {
        unsafe {
            let _ = CoInitializeEx(None, COINIT_APARTMENTTHREADED);
            let uia: IUIAutomation = CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER)
                .map_err(|e| format!("uia_init_failed: {e}"))?;
            let cache_req = uia
                .CreateCacheRequest()
                .map_err(|e| format!("uia_cache_req_failed: {e}"))?;

            // Batch-fetch ALL properties + pattern availability flags in ONE cross-process COM RPC!
            let props = [
                UIA_NamePropertyId,
                UIA_AutomationIdPropertyId,
                UIA_ControlTypePropertyId,
                UIA_BoundingRectanglePropertyId,
                UIA_IsEnabledPropertyId,
                UIA_IsOffscreenPropertyId,
                UIA_NativeWindowHandlePropertyId,
                UIA_ProcessIdPropertyId,
                UIA_RuntimeIdPropertyId,
                UIA_ValueValuePropertyId,
                UIA_ValueIsReadOnlyPropertyId,
                UIA_SelectionItemIsSelectedPropertyId,
                UIA_IsInvokePatternAvailablePropertyId,
                UIA_IsValuePatternAvailablePropertyId,
                UIA_IsSelectionItemPatternAvailablePropertyId,
                UIA_IsTogglePatternAvailablePropertyId,
                UIA_IsExpandCollapsePatternAvailablePropertyId,
                UIA_IsScrollPatternAvailablePropertyId,
            ];
            for pid in props {
                let _ = cache_req.AddProperty(pid);
            }
            let _ = cache_req.SetTreeScope(TreeScope_Element);

            Ok(Self {
                uia,
                cache_req,
                snapshot: None,
                accessibility_revision: 0,
                index_history: HashMap::new(),
                diff_history: HashMap::new(),
            })
        }
    }

    pub fn owns_snapshot(&self, snapshot_id: &str) -> bool {
        self.snapshot
            .as_ref()
            .map(|s| s.id == snapshot_id)
            .unwrap_or(false)
    }

    pub fn clear_snapshot(&mut self) {
        self.snapshot = None;
    }

    pub fn clear_all_history(&mut self) {
        self.snapshot = None;
        self.diff_history.clear();
        self.index_history.clear();
    }

    fn stable_index_for(&mut self, window_key: &str, element_key: &str) -> i32 {
        if self.index_history.len() > 32 && !self.index_history.contains_key(window_key) {
            if let Some(oldest) = self.index_history.keys().next().cloned() {
                self.index_history.remove(&oldest);
            }
        }
        let state = self
            .index_history
            .entry(window_key.to_string())
            .or_insert_with(|| WindowIndexState {
                next_index: 1,
                id_to_index: HashMap::new(),
            });
        if let Some(&existing) = state.id_to_index.get(element_key) {
            return existing;
        }
        let idx = state.next_index;
        state.next_index += 1;
        state.id_to_index.insert(element_key.to_string(), idx);
        idx
    }

    fn get_cached_bool(el: &IUIAutomationElement, prop_id: windows::Win32::UI::Accessibility::UIA_PROPERTY_ID) -> bool {
        unsafe {
            el.GetCachedPropertyValue(prop_id)
                .ok()
                .and_then(|v| bool::try_from(&v).ok())
                .unwrap_or(false)
        }
    }

    fn get_cached_string(el: &IUIAutomationElement, prop_id: windows::Win32::UI::Accessibility::UIA_PROPERTY_ID) -> String {
        unsafe {
            el.GetCachedPropertyValue(prop_id)
                .ok()
                .and_then(|v| BSTR::try_from(&v).ok())
                .map(|b| b.to_string())
                .unwrap_or_default()
        }
    }

    fn get_runtime_id(el: &IUIAutomationElement) -> Vec<i32> {
        unsafe {
            let Ok(sa) = el.GetRuntimeId() else {
                return Vec::new();
            };
            if sa.is_null() {
                return Vec::new();
            }
            let mut out = Vec::new();
            let raw = &*sa;
            if raw.cDims == 1 && !raw.pvData.is_null() {
                let count = raw.rgsabound[0].cElements as usize;
                let slice = std::slice::from_raw_parts(raw.pvData as *const i32, count);
                out.extend_from_slice(slice);
            }
            let _ = SafeArrayDestroy(sa);
            out
        }
    }

    fn control_type_name(id: i32) -> &'static str {
        match id {
            50000 => "ControlType.Button",
            50001 => "ControlType.Calendar",
            50002 => "ControlType.CheckBox",
            50003 => "ControlType.ComboBox",
            50004 => "ControlType.Edit",
            50005 => "ControlType.Hyperlink",
            50006 => "ControlType.Image",
            50007 => "ControlType.ListItem",
            50008 => "ControlType.List",
            50009 => "ControlType.Menu",
            50010 => "ControlType.MenuBar",
            50011 => "ControlType.MenuItem",
            50012 => "ControlType.ProgressBar",
            50013 => "ControlType.RadioButton",
            50014 => "ControlType.ScrollBar",
            50015 => "ControlType.Slider",
            50016 => "ControlType.Spinner",
            50017 => "ControlType.StatusBar",
            50018 => "ControlType.Tab",
            50019 => "ControlType.TabItem",
            50020 => "ControlType.Text",
            50021 => "ControlType.ToolBar",
            50022 => "ControlType.ToolTip",
            50023 => "ControlType.Tree",
            50024 => "ControlType.TreeItem",
            50025 => "ControlType.Custom",
            50026 => "ControlType.Group",
            50027 => "ControlType.Thumb",
            50028 => "ControlType.DataGrid",
            50029 => "ControlType.DataItem",
            50030 => "ControlType.Document",
            50031 => "ControlType.SplitButton",
            50032 => "ControlType.Window",
            50033 => "ControlType.Pane",
            50034 => "ControlType.Header",
            50035 => "ControlType.HeaderItem",
            50036 => "ControlType.Table",
            50037 => "ControlType.TitleBar",
            50038 => "ControlType.Separator",
            _ => "ControlType.Custom",
        }
    }

    fn stable_id_for(pid: i32, rid: &[i32]) -> String {
        if rid.is_empty() {
            return String::new();
        }
        let joined = rid
            .iter()
            .map(|n| n.to_string())
            .collect::<Vec<_>>()
            .join(".");
        format!("uia:{pid}:{joined}")
    }

    fn is_chromium_wrapper(
        window_class: &str,
        role: &str,
        name: &str,
        auto_id: &str,
        value: &str,
        available_actions: &[&str],
    ) -> bool {
        if window_class != "Chrome_WidgetWin_1" {
            return false;
        }
        if !matches!(
            role,
            "ControlType.Group" | "ControlType.Custom" | "ControlType.Pane"
        ) {
            return false;
        }
        name.is_empty() && auto_id.is_empty() && value.is_empty() && available_actions.is_empty()
    }

    fn is_skeleton_element(
        role: &str,
        name: &str,
        auto_id: &str,
        value: &str,
        available_actions: &[&str],
    ) -> bool {
        if !available_actions.is_empty() {
            return true;
        }
        if matches!(
            role,
            "ControlType.Window"
                | "ControlType.Document"
                | "ControlType.ToolBar"
                | "ControlType.MenuBar"
                | "ControlType.Menu"
                | "ControlType.Tab"
                | "ControlType.TabItem"
                | "ControlType.List"
                | "ControlType.Tree"
                | "ControlType.Table"
                | "ControlType.DataGrid"
                | "ControlType.Header"
                | "ControlType.StatusBar"
                | "ControlType.TitleBar"
                | "ControlType.Button"
                | "ControlType.Edit"
                | "ControlType.CheckBox"
                | "ControlType.RadioButton"
                | "ControlType.ComboBox"
                | "ControlType.Hyperlink"
                | "ControlType.MenuItem"
                | "ControlType.SplitButton"
                | "ControlType.Slider"
        ) {
            return true;
        }
        if matches!(
            role,
            "ControlType.Pane" | "ControlType.Group" | "ControlType.Custom"
        ) {
            return !name.is_empty() || !auto_id.is_empty() || !value.is_empty();
        }
        false
    }

    fn find_element_by_stable_id(
        &self,
        hwnd: isize,
        element_id: &str,
    ) -> Result<IUIAutomationElement, String> {
        let target = element_id.trim();
        if target.is_empty() {
            return Err("element_not_found: element_id is empty".to_string());
        }
        if let Some(snap) = &self.snapshot {
            if snap.hwnd == hwnd {
                if let Some(el) = snap.by_id.get(target) {
                    if unsafe { el.CurrentProcessId().is_ok() } {
                        return Ok(el.clone());
                    }
                }
            }
        }
        unsafe {
            let root = self
                .uia
                .ElementFromHandle(HWND(hwnd as *mut _))
                .map_err(|e| format!("element_not_found: UIA root failed: {e}"))?;
            let cond = self
                .uia
                .CreateTrueCondition()
                .map_err(|e| format!("element_not_found: condition failed: {e}"))?;
            let arr = root
                .FindAll(TreeScope_Descendants, &cond)
                .map_err(|e| format!("element_not_found: FindAll failed: {e}"))?;
            let len = arr.Length().unwrap_or(0);
            let mut found: Option<IUIAutomationElement> = None;
            for i in 0..len {
                if let Ok(el) = arr.GetElement(i) {
                    let pid = el.CurrentProcessId().unwrap_or(0);
                    let rid = Self::get_runtime_id(&el);
                    if Self::stable_id_for(pid, &rid) == target {
                        if found.is_some() {
                            return Err(format!(
                                "element_not_found: element_id '{target}' matched multiple controls; refresh get_window_state"
                            ));
                        }
                        found = Some(el);
                    }
                }
            }
            found.ok_or_else(|| {
                format!(
                    "element_not_found: element_id '{target}' was not found in window {hwnd}; refresh get_window_state"
                )
            })
        }
    }

    pub fn get_window_state(
        &mut self,
        win: &WindowInfo,
        control_session_id: &str,
        include_text: bool,
        skeleton: bool,
        root_element_id: Option<&str>,
        disable_diffing: bool,
        tree_shown_to_model: bool,
    ) -> Value {
        let root_el = if let Some(rid) = root_element_id.map(str::trim).filter(|s| !s.is_empty()) {
            match self.find_element_by_stable_id(win.hwnd, rid) {
                Ok(el) => el,
                Err(msg) => {
                    return json!({
                        "ok": false,
                        "error_code": "element_not_found",
                        "outcome": "not_executed",
                        "message": msg
                    });
                }
            }
        } else {
            match unsafe { self.uia.ElementFromHandle(HWND(win.hwnd as *mut _)) } {
                Ok(el) => el,
                Err(e) => {
                    return json!({
                        "ok": false,
                        "error_code": "window_not_found",
                        "outcome": "not_executed",
                        "message": format!("window_not_found: UIA root unavailable for hwnd {}: {e}", win.hwnd)
                    });
                }
            }
        };

        let mut elements_json = Vec::new();
        let mut tree_lines = Vec::new();
        let mut by_index = HashMap::new();
        let mut identities = HashMap::new();
        let mut by_id = HashMap::new();
        let mut current_diff_items: HashMap<String, ElemDiffEntry> = HashMap::new();
        let mut current_order: Vec<String> = Vec::new();
        let mut current_json_by_key: HashMap<String, Value> = HashMap::new();
        let mut selected_elements: Vec<String> = Vec::new();
        let mut wrappers_skipped = 0usize;
        let mut has_unreadable_elements = false;
        let mut truncated = false;
        let index_window_key = format!("{}:{}:{}", control_session_id, win.hwnd, win.pid);
        let diff_key = format!(
            "{}:{}:{}:skel={}:root={}",
            control_session_id,
            win.hwnd,
            win.pid,
            skeleton,
            root_element_id.unwrap_or("")
        );

        if include_text {
            let candidates: Vec<IUIAutomationElement> = unsafe {
                if skeleton {
                    // Shallow BFS (MaxDepth = 4) with per-node BuildUpdatedCache
                    let mut out = Vec::new();
                    if let Ok(walker) = self.uia.ControlViewWalker() {
                        let mut queue: VecDeque<(IUIAutomationElement, usize)> = VecDeque::new();
                        queue.push_back((root_el.clone(), 0));
                        while let Some((node, depth)) = queue.pop_front() {
                            if depth >= 4 || out.len() >= MAX_ELEMENTS {
                                if out.len() >= MAX_ELEMENTS {
                                    truncated = true;
                                }
                                continue;
                            }
                            match walker.GetFirstChildElementBuildCache(&node, &self.cache_req) {
                                Ok(mut child) => loop {
                                    out.push(child.clone());
                                    if out.len() >= MAX_ELEMENTS {
                                        truncated = true;
                                        break;
                                    }
                                    queue.push_back((child.clone(), depth + 1));
                                    match walker
                                        .GetNextSiblingElementBuildCache(&child, &self.cache_req)
                                    {
                                        Ok(next) => child = next,
                                        Err(e) => {
                                            if e.code().0 != 0 {
                                                has_unreadable_elements = true;
                                            }
                                            break;
                                        }
                                    }
                                },
                                Err(e) => {
                                    if e.code().0 != 0 {
                                        has_unreadable_elements = true;
                                    }
                                }
                            }
                        }
                    } else {
                        has_unreadable_elements = true;
                    }
                    out
                } else {
                    // SINGLE cross-process COM RPC fetching ALL descendants + ALL cached properties!
                    let mut out = Vec::new();
                    if let Ok(cond) = self.uia.CreateTrueCondition() {
                        match root_el.FindAllBuildCache(TreeScope_Descendants, &cond, &self.cache_req)
                        {
                            Ok(arr) => {
                                let len = arr.Length().unwrap_or(0);
                                for i in 0..len {
                                    match arr.GetElement(i) {
                                        Ok(el) => out.push(el),
                                        Err(_) => has_unreadable_elements = true,
                                    }
                                }
                            }
                            Err(_) => has_unreadable_elements = true,
                        }
                    } else {
                        has_unreadable_elements = true;
                    }
                    out
                }
            };

            let mut fallback_seq = 0usize;
            for el in candidates {
                if elements_json.len() >= MAX_ELEMENTS {
                    truncated = true;
                    break;
                }
                fallback_seq += 1;
                let ctrl_type_res = unsafe { el.CachedControlType() };
                let name_res = unsafe { el.CachedName() };
                let rect_res = unsafe { el.CachedBoundingRectangle() };
                if ctrl_type_res.is_err() && name_res.is_err() && rect_res.is_err() {
                    has_unreadable_elements = true;
                    continue;
                }
                let name = name_res.map(|b| b.to_string()).unwrap_or_default();
                let auto_id = unsafe {
                    el.CachedAutomationId()
                        .map(|b| b.to_string())
                        .unwrap_or_default()
                };
                let ctrl_type = ctrl_type_res.map(|c| c.0).unwrap_or(50025);
                let role = Self::control_type_name(ctrl_type);
                let enabled = unsafe { el.CachedIsEnabled().map(|b| b.as_bool()).unwrap_or(true) };
                let offscreen = unsafe {
                    el.CachedIsOffscreen()
                        .map(|b| b.as_bool())
                        .unwrap_or(false)
                };
                let pid = unsafe { el.CachedProcessId().unwrap_or(win.pid as i32) };
                let native_hwnd = unsafe {
                    el.CachedNativeWindowHandle()
                        .map(|h| h.0 as isize)
                        .unwrap_or(0)
                };
                let rect = rect_res.unwrap_or_default();
                let w = (rect.right - rect.left).max(0);
                let h = (rect.bottom - rect.top).max(0);

                let invoke = Self::get_cached_bool(&el, UIA_IsInvokePatternAvailablePropertyId);
                let has_value = Self::get_cached_bool(&el, UIA_IsValuePatternAvailablePropertyId);
                let val_ro = Self::get_cached_bool(&el, UIA_ValueIsReadOnlyPropertyId);
                let value = if has_value {
                    Self::get_cached_string(&el, UIA_ValueValuePropertyId)
                } else {
                    String::new()
                };
                let selection =
                    Self::get_cached_bool(&el, UIA_IsSelectionItemPatternAvailablePropertyId);
                let selected = if selection {
                    Self::get_cached_bool(&el, UIA_SelectionItemIsSelectedPropertyId)
                } else {
                    false
                };
                let toggle = Self::get_cached_bool(&el, UIA_IsTogglePatternAvailablePropertyId);
                let expand_collapse =
                    Self::get_cached_bool(&el, UIA_IsExpandCollapsePatternAvailablePropertyId);
                let scroll = Self::get_cached_bool(&el, UIA_IsScrollPatternAvailablePropertyId);

                let mut avail: Vec<&'static str> = Vec::new();
                if invoke {
                    avail.push("invoke");
                }
                if has_value && !val_ro {
                    avail.push("set_value");
                }
                if selection {
                    avail.push("select");
                }
                if toggle {
                    avail.push("toggle");
                }
                if expand_collapse {
                    avail.push("expand");
                    avail.push("collapse");
                }
                if scroll {
                    avail.push("scroll");
                }

                if Self::is_chromium_wrapper(
                    &win.class_name,
                    role,
                    &name,
                    &auto_id,
                    &value,
                    &avail,
                ) {
                    wrappers_skipped += 1;
                    continue;
                }
                if name.is_empty() && auto_id.is_empty() && value.is_empty() && (w <= 0 || h <= 0) {
                    continue;
                }
                if skeleton && !Self::is_skeleton_element(role, &name, &auto_id, &value, &avail) {
                    continue;
                }

                let rid = Self::get_runtime_id(&el);
                let stable_id = Self::stable_id_for(pid, &rid);
                let elem_key = if !stable_id.is_empty() {
                    stable_id.clone()
                } else {
                    format!("anon:{role}:{auto_id}:{name}:{fallback_seq}")
                };
                let index = self.stable_index_for(&index_window_key, &elem_key);

                by_index.insert(index, el.clone());
                identities.insert(
                    index,
                    ElementIdentity {
                        name: name.clone(),
                        automation_id: auto_id.clone(),
                        rect: (rect.left, rect.top, w, h),
                    },
                );
                if !stable_id.is_empty() {
                    by_id.insert(stable_id.clone(), el.clone());
                }

                let mut line = format!("[{index}] {role}: {name}");
                if !value.is_empty() {
                    line.push_str(&format!(" = {value}"));
                }
                if !avail.is_empty() {
                    line.push_str(&format!(" [actions={}]", avail.join(",")));
                }
                if skeleton && !stable_id.is_empty() {
                    line.push_str(&format!(" [id={stable_id}]"));
                }
                tree_lines.push(line.clone());

                let mut elem_obj = serde_json::Map::new();
                elem_obj.insert("index".to_string(), json!(index));
                elem_obj.insert("actionable".to_string(), json!(true));
                if !stable_id.is_empty() {
                    elem_obj.insert("element_id".to_string(), json!(stable_id));
                }
                elem_obj.insert("role".to_string(), json!(role));
                if !name.is_empty() {
                    elem_obj.insert("name".to_string(), json!(name));
                }
                if !value.is_empty() {
                    elem_obj.insert("value".to_string(), json!(value));
                }
                if !auto_id.is_empty() {
                    elem_obj.insert("automation_id".to_string(), json!(auto_id));
                }
                elem_obj.insert("enabled".to_string(), json!(enabled));
                if offscreen {
                    elem_obj.insert("offscreen".to_string(), json!(true));
                }
                if invoke {
                    elem_obj.insert("invokable".to_string(), json!(true));
                }
                if selected {
                    elem_obj.insert("selected".to_string(), json!(true));
                    selected_elements.push(format!("[{index}] {role}: {name}"));
                }
                if !avail.is_empty() {
                    elem_obj.insert("available_actions".to_string(), json!(avail));
                }
                if native_hwnd != 0 {
                    elem_obj.insert("native_window_handle".to_string(), json!(native_hwnd));
                }
                elem_obj.insert(
                    "rect".to_string(),
                    json!({
                        "x": rect.left - win.rect.x,
                        "y": rect.top - win.rect.y,
                        "width": w,
                        "height": h
                    }),
                );
                elem_obj.insert(
                    "screen_rect".to_string(),
                    json!({
                        "x": rect.left,
                        "y": rect.top,
                        "width": w,
                        "height": h
                    }),
                );
                let elem_val = Value::Object(elem_obj);
                if !current_diff_items.contains_key(&elem_key) {
                    current_order.push(elem_key.clone());
                    current_diff_items.insert(
                        elem_key.clone(),
                        ElemDiffEntry {
                            index,
                            role: role.to_string(),
                            name,
                            value,
                            automation_id: auto_id,
                            enabled,
                            offscreen,
                            invokable: invoke,
                            selected,
                            available_actions: avail.join(","),
                            native_window_handle: native_hwnd,
                            rect: (rect.left - win.rect.x, rect.top - win.rect.y, w, h),
                            line,
                        },
                    );
                    current_json_by_key.insert(elem_key, elem_val.clone());
                }
                elements_json.push(elem_val);
            }
        }

        let seq = SNAP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis())
            .unwrap_or(0);
        let snapshot_id = format!("rs-{ts}-{seq}");
        let elem_count = elements_json.len();

        self.snapshot = Some(CachedSnapshot {
            id: snapshot_id.clone(),
            control_session_id: control_session_id.to_string(),
            hwnd: win.hwnd,
            pid: win.pid,
            created: Instant::now(),
            rect: win.rect.clone(),
            by_index,
            identities,
            by_id,
        });

        let accessibility_status = if !include_text {
            "not_requested"
        } else if elem_count > 0 {
            "available"
        } else {
            "unavailable"
        };

        let full_tree = tree_lines.join("\n");
        let (a11y_format, a11y_revision, a11y_base_revision, a11y_tree, a11y_delta, diff_fallback_note) =
            if !include_text {
                ("not_requested", Value::Null, Value::Null, String::new(), Value::Null, None)
            } else {
                self.accessibility_revision += 1;
                let revision = self.accessibility_revision;
                if !tree_shown_to_model {
                    let prev_rev = self
                        .diff_history
                        .get(&diff_key)
                        .map(|b| json!(b.revision))
                        .unwrap_or(Value::Null);
                    (
                        "hidden",
                        json!(revision),
                        prev_rev.clone(),
                        String::new(),
                        json!({ "format": "hidden", "revision": revision, "base_revision": prev_rev }),
                        None,
                    )
                } else {
                    let prev = self.diff_history.get(&diff_key);
                    let force_full =
                        prev.is_none() || disable_diffing || has_unreadable_elements || truncated;
                    let result = if force_full {
                        (
                            "full",
                            json!(revision),
                            Value::Null,
                            full_tree.clone(),
                            json!({
                                "format": "full",
                                "reset": true,
                                "revision": revision,
                                "base_revision": Value::Null,
                                "unchanged_count": 0,
                            }),
                            None,
                        )
                    } else {
                        let base = prev.unwrap();
                        let base_rev = base.revision;
                        let mut added: Vec<Value> = Vec::new();
                        let mut removed: Vec<Value> = Vec::new();
                        let mut changed: Vec<Value> = Vec::new();
                        let mut unchanged_count = 0usize;
                        let mut delta_lines: Vec<String> = Vec::new();

                        for (k, before) in &base.items {
                            if !current_diff_items.contains_key(k) {
                                delta_lines.push(format!("- {}", before.line));
                                removed.push(json!({
                                    "element_id": k,
                                    "index": before.index,
                                    "role": before.role,
                                    "name": before.name,
                                }));
                            }
                        }
                        for k in &current_order {
                            let now = &current_diff_items[k];
                            match base.items.get(k) {
                                None => {
                                    delta_lines.push(format!("+ {}", now.line));
                                    if let Some(v) = current_json_by_key.get(k) {
                                        added.push(v.clone());
                                    }
                                }
                                Some(before) => {
                                    if now == before {
                                        unchanged_count += 1;
                                    } else {
                                        let mut fields = Vec::new();
                                        if now.index != before.index { fields.push("index"); }
                                        if now.role != before.role { fields.push("role"); }
                                        if now.name != before.name { fields.push("name"); }
                                        if now.value != before.value { fields.push("value"); }
                                        if now.automation_id != before.automation_id { fields.push("automation_id"); }
                                        if now.enabled != before.enabled { fields.push("enabled"); }
                                        if now.offscreen != before.offscreen { fields.push("offscreen"); }
                                        if now.invokable != before.invokable { fields.push("invokable"); }
                                        if now.selected != before.selected { fields.push("selected"); }
                                        if now.available_actions != before.available_actions { fields.push("available_actions"); }
                                        if now.native_window_handle != before.native_window_handle { fields.push("native_window_handle"); }
                                        if now.rect != before.rect { fields.push("rect"); }
                                        delta_lines.push(format!("~ {}", now.line));
                                        changed.push(json!({
                                            "element_id": k,
                                            "index": now.index,
                                            "fields": fields,
                                            "element": current_json_by_key.get(k).cloned().unwrap_or(Value::Null),
                                        }));
                                    }
                                }
                            }
                        }

                        if added.is_empty() && removed.is_empty() && changed.is_empty() {
                            (
                                "no_change",
                                json!(revision),
                                json!(base_rev),
                                "No accessibility changes.".to_string(),
                                json!({
                                    "format": "no_change",
                                    "reset": false,
                                    "revision": revision,
                                    "base_revision": base_rev,
                                    "added": [],
                                    "removed": [],
                                    "changed": [],
                                    "unchanged_count": unchanged_count,
                                }),
                                None,
                            )
                        } else {
                            let delta_tree = delta_lines.join("\n");
                            if !full_tree.is_empty() && delta_tree.len() >= full_tree.len() {
                                (
                                    "full",
                                    json!(revision),
                                    json!(base_rev),
                                    full_tree.clone(),
                                    json!({
                                        "format": "full",
                                        "reset": false,
                                        "revision": revision,
                                        "base_revision": base_rev,
                                        "fallback_reason": "diff_too_large",
                                        "unchanged_count": unchanged_count,
                                    }),
                                    Some("Diff too large; showing full accessibility tree."),
                                )
                            } else {
                                (
                                    "delta",
                                    json!(revision),
                                    json!(base_rev),
                                    delta_tree,
                                    json!({
                                        "format": "delta",
                                        "reset": false,
                                        "revision": revision,
                                        "base_revision": base_rev,
                                        "added": added,
                                        "removed": removed,
                                        "changed": changed,
                                        "unchanged_count": unchanged_count,
                                    }),
                                    None,
                                )
                            }
                        }
                    };
                    if self.diff_history.len() > 32 && !self.diff_history.contains_key(&diff_key) {
                        if let Some(oldest) = self.diff_history.keys().next().cloned() {
                            self.diff_history.remove(&oldest);
                        }
                    }
                    self.diff_history.insert(
                        diff_key,
                        AccessibilityBaseline {
                            revision,
                            items: current_diff_items,
                        },
                    );
                    result
                }
            };

        let mut out = json!({
            "ok": true,
            "action": "get_window_state",
            "engine": "rust_native_uia",
            "window": win.to_json(),
            "snapshot_id": snapshot_id,
            "screenshot_id": Value::Null,
            "screenshot": Value::Null,
            "elements": elements_json,
            "element_count": elem_count,
            "accessibility_status": accessibility_status,
            "accessibility_revision": a11y_revision,
            "accessibility_base_revision": a11y_base_revision,
            "accessibility_delta": a11y_delta,
            "accessibility_format": a11y_format,
            "tree_shown_to_model": include_text && tree_shown_to_model,
            "dispatch": "background",
            "accessibility": if include_text {
                json!({
                    "status": accessibility_status,
                    "format": a11y_format,
                    "tree_shown_to_model": tree_shown_to_model,
                    "base_revision": a11y_base_revision,
                    "revision": a11y_revision,
                    "delta": a11y_delta,
                    "tree": a11y_tree,
                    "document_text": "",
                    "focused_element": "",
                    "selected_text": "",
                    "selected_elements": selected_elements,
                    "wrappers_skipped": wrappers_skipped,
                })
            } else {
                Value::Null
            },
            "message": format!("State captured for '{}' ({elem_count} elements, native UIA, {a11y_format})", win.process_name)
        });
        if let Some(note) = diff_fallback_note {
            out["note"] = json!(note);
        }
        if wrappers_skipped > 0 {
            out["wrappers_skipped"] = json!(wrappers_skipped);
        }
        if has_unreadable_elements {
            out["has_unreadable_elements"] = json!(true);
            if let Some(a11y) = out.get_mut("accessibility").and_then(|v| v.as_object_mut()) {
                a11y.insert("has_unreadable_elements".to_string(), json!(true));
            }
        }
        if truncated {
            if let Some(a11y) = out.get_mut("accessibility").and_then(|v| v.as_object_mut()) {
                a11y.insert("truncated".to_string(), json!(true));
            }
        }
        if skeleton {
            out["skeleton"] = json!(true);
        }
        if let Some(rid) = root_element_id {
            out["root_element_id"] = json!(rid);
        }
        out
    }

    fn resolve_element(
        &self,
        win: &WindowInfo,
        control_session_id: &str,
        snapshot_id: Option<&str>,
        element_index: Option<i32>,
        element_id: Option<&str>,
    ) -> Result<IUIAutomationElement, (&'static str, String)> {
        if let Some(eid) = element_id.map(str::trim).filter(|s| !s.is_empty()) {
            return self
                .find_element_by_stable_id(win.hwnd, eid)
                .map_err(|m| ("element_not_found", m));
        }
        let Some(idx) = element_index.filter(|&v| v > 0) else {
            return Err((
                "element_not_found",
                "element_not_found: pass element_index (with snapshot_id) or element_id"
                    .to_string(),
            ));
        };
        let Some(sid) = snapshot_id.map(str::trim).filter(|s| !s.is_empty()) else {
            return Err((
                "snapshot_required",
                "snapshot_required: pass snapshot_id from the latest get_window_state".to_string(),
            ));
        };
        let Some(snap) = &self.snapshot else {
            return Err((
                "stale_snapshot",
                "stale_snapshot: snapshot expired or consumed; refresh get_window_state"
                    .to_string(),
            ));
        };
        if snap.id != sid
            || snap.control_session_id != control_session_id
            || snap.hwnd != win.hwnd
            || snap.pid != win.pid
            || snap.created.elapsed().as_secs() > SNAPSHOT_TTL_SECS
        {
            return Err((
                "stale_snapshot",
                "stale_snapshot: snapshot expired, consumed, or belongs to another window/session; refresh get_window_state".to_string(),
            ));
        }
        let cur_rect = get_dwm_rect(HWND(win.hwnd as *mut _));
        if cur_rect.x != snap.rect.x
            || cur_rect.y != snap.rect.y
            || cur_rect.width != snap.rect.width
            || cur_rect.height != snap.rect.height
        {
            return Err((
                "stale_snapshot",
                "stale_snapshot: window moved or resized; refresh get_window_state".to_string(),
            ));
        }
        let el = snap.by_index.get(&idx).cloned().ok_or_else(|| {
            (
                "element_not_found",
                format!("element_not_found: index {idx} was not in this observation"),
            )
        })?;
        // Invariant I2: verify live element identity & geometry have not drifted since observation.
        if let Some(expected) = snap.identities.get(&idx) {
            let live_name = unsafe { el.CurrentName().map(|b| b.to_string()).unwrap_or_default() };
            let live_auto = unsafe {
                el.CurrentAutomationId()
                    .map(|b| b.to_string())
                    .unwrap_or_default()
            };
            let live_rect = unsafe { el.CurrentBoundingRectangle().unwrap_or_default() };
            let live_id = ElementIdentity {
                name: live_name,
                automation_id: live_auto,
                rect: (
                    live_rect.left,
                    live_rect.top,
                    (live_rect.right - live_rect.left).max(0),
                    (live_rect.bottom - live_rect.top).max(0),
                ),
            };
            if live_id != *expected {
                return Err((
                    "stale_snapshot",
                    "stale_snapshot: element identity or geometry changed; refresh get_window_state".to_string(),
                ));
            }
        }
        Ok(el)
    }

    fn supported_secondary_actions(el: &IUIAutomationElement) -> Vec<&'static str> {
        let mut out = Vec::new();
        unsafe {
            if el.GetCurrentPattern(UIA_InvokePatternId).is_ok() {
                out.push("invoke");
            }
            if el.GetCurrentPattern(UIA_ExpandCollapsePatternId).is_ok() {
                out.push("expand");
                out.push("collapse");
            }
            if el.GetCurrentPattern(UIA_TogglePatternId).is_ok() {
                out.push("toggle");
            }
            if el.GetCurrentPattern(UIA_SelectionItemPatternId).is_ok() {
                out.push("select");
            }
            if el.GetCurrentPattern(UIA_ScrollPatternId).is_ok() {
                out.push("scroll_down");
                out.push("scroll_up");
            }
        }
        out
    }

    pub fn perform_secondary_action(
        &mut self,
        win: &WindowInfo,
        control_session_id: &str,
        snapshot_id: Option<&str>,
        element_index: Option<i32>,
        element_id: Option<&str>,
        secondary_action: &str,
    ) -> Value {
        let perform = secondary_action.trim().to_lowercase();
        if perform.is_empty() {
            return json!({
                "ok": false,
                "error_code": "invalid_action",
                "outcome": "not_executed",
                "message": "perform_secondary_action requires 'secondary_action'"
            });
        }
        let el = match self.resolve_element(win, control_session_id, snapshot_id, element_index, element_id) {
            Ok(e) => e,
            Err((code, msg)) => {
                return json!({
                    "ok": false,
                    "error_code": code,
                    "outcome": "not_executed",
                    "message": msg
                });
            }
        };
        let label = element_id
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| element_index.unwrap_or(0).to_string());

        let needs_fg = matches!(perform.as_str(), "focus" | "set_focus");
        if !needs_fg {
            let enabled = unsafe { el.CurrentIsEnabled().map(|b| b.as_bool()).unwrap_or(true) };
            if !enabled {
                return json!({
                    "ok": false,
                    "error_code": "element_disabled",
                    "outcome": "not_executed",
                    "message": format!("element_disabled: element {label} is disabled (IsEnabled=false); cannot perform '{perform}'")
                });
            }
        }

        let res = unsafe {
            match perform.as_str() {
                "invoke" | "press" | "click" => {
                    match el
                        .GetCurrentPattern(UIA_InvokePatternId)
                        .and_then(|p| p.cast::<IUIAutomationInvokePattern>())
                    {
                        Ok(pat) => match pat.Invoke() {
                            Ok(()) => Ok(("invoke_pattern", format!("Performed '{perform}' on element {label} via InvokePattern"))),
                            Err(e) => Err(("invoke_failed", format!("InvokePattern failed: {e}"), vec![])),
                        },
                        Err(_) => {
                            let alt = Self::supported_secondary_actions(&el);
                            let hint = if !alt.is_empty() {
                                format!(" Try secondary_action='{}' (supported: {}).", alt[0], alt.join(", "))
                            } else {
                                String::new()
                            };
                            Err((
                                "background_unavailable",
                                format!("Element {label} does not support InvokePattern.{hint}"),
                                alt,
                            ))
                        }
                    }
                }
                "toggle" | "switch" => match el
                    .GetCurrentPattern(UIA_TogglePatternId)
                    .and_then(|p| p.cast::<IUIAutomationTogglePattern>())
                {
                    Ok(pat) => pat
                        .Toggle()
                        .map(|_| ("toggle_pattern", format!("Performed '{perform}' on element {label} via TogglePattern")))
                        .map_err(|e| ("toggle_failed", format!("TogglePattern failed: {e}"), vec![])),
                    Err(_) => Err((
                        "background_unavailable",
                        format!("Element {label} does not support TogglePattern"),
                        Self::supported_secondary_actions(&el),
                    )),
                },
                "select" | "add_to_selection" | "remove_from_selection" => match el
                    .GetCurrentPattern(UIA_SelectionItemPatternId)
                    .and_then(|p| p.cast::<IUIAutomationSelectionItemPattern>())
                {
                    Ok(pat) => {
                        let r = match perform.as_str() {
                            "add_to_selection" => pat.AddToSelection(),
                            "remove_from_selection" => pat.RemoveFromSelection(),
                            _ => pat.Select(),
                        };
                        r.map(|_| ("selection_pattern", format!("Performed '{perform}' on element {label} via SelectionItemPattern")))
                            .map_err(|e| ("selection_failed", format!("SelectionItemPattern failed: {e}"), vec![]))
                    }
                    Err(_) => Err((
                        "background_unavailable",
                        format!("Element {label} does not support SelectionItemPattern"),
                        Self::supported_secondary_actions(&el),
                    )),
                },
                "expand" | "collapse" => match el
                    .GetCurrentPattern(UIA_ExpandCollapsePatternId)
                    .and_then(|p| p.cast::<IUIAutomationExpandCollapsePattern>())
                {
                    Ok(pat) => {
                        let r = if perform == "expand" {
                            pat.Expand()
                        } else {
                            pat.Collapse()
                        };
                        r.map(|_| ("expand_pattern", format!("Performed '{perform}' on element {label} via ExpandCollapsePattern")))
                            .map_err(|e| ("expand_failed", format!("ExpandCollapsePattern failed: {e}"), vec![]))
                    }
                    Err(_) => Err((
                        "background_unavailable",
                        format!("Element {label} does not support ExpandCollapsePattern"),
                        Self::supported_secondary_actions(&el),
                    )),
                },
                "focus" | "set_focus" => el
                    .SetFocus()
                    .map(|_| ("set_focus", format!("Focused element {label}")))
                    .map_err(|e| ("focus_failed", format!("SetFocus failed: {e}"), vec![])),
                "scroll_up" | "scroll_down" | "scroll_left" | "scroll_right" => match el
                    .GetCurrentPattern(UIA_ScrollPatternId)
                    .and_then(|p| p.cast::<IUIAutomationScrollPattern>())
                {
                    Ok(pat) => {
                        let r = match perform.as_str() {
                            "scroll_up" => pat.Scroll(ScrollAmount_NoAmount, ScrollAmount_LargeDecrement),
                            "scroll_down" => pat.Scroll(ScrollAmount_NoAmount, ScrollAmount_LargeIncrement),
                            "scroll_left" => pat.Scroll(ScrollAmount_LargeDecrement, ScrollAmount_NoAmount),
                            _ => pat.Scroll(ScrollAmount_LargeIncrement, ScrollAmount_NoAmount),
                        };
                        r.map(|_| ("scroll_pattern", format!("Performed '{perform}' on element {label} via ScrollPattern")))
                            .map_err(|e| ("scroll_failed", format!("ScrollPattern failed: {e}"), vec![]))
                    }
                    Err(_) => Err((
                        "background_unavailable",
                        format!("Element {label} does not support ScrollPattern"),
                        Self::supported_secondary_actions(&el),
                    )),
                },
                _ => Err((
                    "invalid_action",
                    format!("unknown perform '{perform}'"),
                    vec![],
                )),
            }
        };

        // Single-use snapshot consumption after mutation
        self.snapshot = None;

        match res {
            Ok((method, msg)) => json!({
                "ok": true,
                "engine": "rust_native_uia",
                "dispatch": if needs_fg { "foreground" } else { "background" },
                "method": method,
                "outcome": "dispatched",
                "needs_observation": true,
                "message": msg
            }),
            Err((code, msg, alt)) => {
                let mut err = json!({
                    "ok": false,
                    "error_code": code,
                    "background_unavailable": code == "background_unavailable",
                    "outcome": "not_executed",
                    "message": msg
                });
                if !alt.is_empty() {
                    err["supported_secondary_actions"] = json!(alt);
                }
                err
            }
        }
    }

    pub fn set_value(
        &mut self,
        win: &WindowInfo,
        control_session_id: &str,
        snapshot_id: Option<&str>,
        element_index: Option<i32>,
        element_id: Option<&str>,
        value: &str,
    ) -> Value {
        let el = match self.resolve_element(win, control_session_id, snapshot_id, element_index, element_id) {
            Ok(e) => e,
            Err((code, msg)) => {
                return json!({
                    "ok": false,
                    "error_code": code,
                    "outcome": "not_executed",
                    "message": msg
                });
            }
        };
        let label = element_id
            .filter(|s| !s.is_empty())
            .map(String::from)
            .unwrap_or_else(|| element_index.unwrap_or(0).to_string());

        let result = unsafe {
            match el
                .GetCurrentPattern(UIA_ValuePatternId)
                .and_then(|p| p.cast::<IUIAutomationValuePattern>())
            {
                Ok(pat) => {
                    let bstr = BSTR::from(value);
                    match pat.SetValue(&bstr) {
                        Ok(()) => {
                            let readback = pat
                                .CurrentValue()
                                .map(|b| b.to_string())
                                .unwrap_or_default();
                            let verified = readback == value;
                            if verified {
                                json!({
                                    "ok": true,
                                    "engine": "rust_native_uia",
                                    "method": "value_pattern",
                                    "verified": true,
                                    "outcome": "verified",
                                    "needs_observation": false,
                                    "message": format!("Set element {label} value and read it back")
                                })
                            } else {
                                json!({
                                    "ok": false,
                                    "error_code": "value_verification_failed",
                                    "method": "value_pattern",
                                    "verified": false,
                                    "outcome": "unknown",
                                    "needs_observation": true,
                                    "message": format!("Set element {label} value, but readback differed; inspect current state before deciding what to do next")
                                })
                            }
                        }
                        Err(e) => json!({
                            "ok": false,
                            "error_code": "set_value_failed",
                            "outcome": "unknown",
                            "message": format!("ValuePattern.SetValue failed: {e}")
                        }),
                    }
                }
                Err(_) => json!({
                    "ok": false,
                    "error_code": "background_unavailable",
                    "background_unavailable": true,
                    "outcome": "not_executed",
                    "message": format!("Element {label} does not support ValuePattern")
                }),
            }
        };
        self.snapshot = None;
        result
    }

    pub fn click_element(
        &mut self,
        win: &WindowInfo,
        control_session_id: &str,
        snapshot_id: Option<&str>,
        element_index: Option<i32>,
        element_id: Option<&str>,
        button: &str,
        click_count: u32,
        dispatch: &str,
        activation_timeout_ms: u64,
    ) -> Value {
        let el = match self.resolve_element(
            win,
            control_session_id,
            snapshot_id,
            element_index,
            element_id,
        ) {
            Ok(e) => e,
            Err((code, msg)) => {
                return json!({
                    "ok": false,
                    "error_code": code,
                    "outcome": "not_executed",
                    "message": msg
                });
            }
        };
        let rect = unsafe { el.CurrentBoundingRectangle().unwrap_or_default() };
        let w = rect.right - rect.left;
        let h = rect.bottom - rect.top;
        if w <= 0 || h <= 0 {
            self.snapshot = None;
            return json!({
                "ok": false,
                "error_code": "target_validation_failed",
                "outcome": "not_executed",
                "message": "target_validation_failed: invalid element rectangle"
            });
        }
        let cx = rect.left + w / 2;
        let cy = rect.top + h / 2;
        // Background left single-click: try UIA Invoke/Toggle/Selection/Expand first (zero focus steal).
        if dispatch == "background" && button == "left" && click_count == 1 {
            let enabled = unsafe { el.CurrentIsEnabled().map(|b| b.as_bool()).unwrap_or(true) };
            if !enabled {
                self.snapshot = None;
                return json!({
                    "ok": false,
                    "error_code": "element_disabled",
                    "outcome": "not_executed",
                    "message": "element_disabled: target element is disabled"
                });
            }
            let uia_method: Option<&'static str> = unsafe {
                if let Ok(pat) = el
                    .GetCurrentPattern(UIA_InvokePatternId)
                    .and_then(|p| p.cast::<IUIAutomationInvokePattern>())
                {
                    if pat.Invoke().is_ok() {
                        Some("uia_window_hit_invoke")
                    } else {
                        None
                    }
                } else if let Ok(pat) = el
                    .GetCurrentPattern(UIA_TogglePatternId)
                    .and_then(|p| p.cast::<IUIAutomationTogglePattern>())
                {
                    if pat.Toggle().is_ok() {
                        Some("uia_window_hit_toggle")
                    } else {
                        None
                    }
                } else if let Ok(pat) = el
                    .GetCurrentPattern(UIA_SelectionItemPatternId)
                    .and_then(|p| p.cast::<IUIAutomationSelectionItemPattern>())
                {
                    if pat.Select().is_ok() {
                        Some("uia_window_hit_select")
                    } else {
                        None
                    }
                } else if let Ok(pat) = el
                    .GetCurrentPattern(UIA_ExpandCollapsePatternId)
                    .and_then(|p| p.cast::<IUIAutomationExpandCollapsePattern>())
                {
                    if pat.Expand().is_ok() {
                        Some("uia_window_hit_expand")
                    } else {
                        None
                    }
                } else {
                    None
                }
            };
            if let Some(method) = uia_method {
                self.snapshot = None;
                let mut res = json!({
                    "ok": true,
                    "engine": "rust_native_uia",
                    "method": method,
                    "button": button,
                    "click_count": click_count,
                    "clicked": { "x": cx, "y": cy },
                    "outcome": "dispatched",
                    "needs_observation": true,
                    "message": format!("Background click via {method} at ({cx}, {cy})")
                });
                if let Some(idx) = element_index {
                    res["element"] = json!(idx);
                }
                if let Some(eid) = element_id {
                    res["element_id"] = json!(eid);
                }
                return res;
            }
        }
        self.snapshot = None;
        let mut res = crate::input::click_point(
            Some(win),
            cx,
            cy,
            button,
            click_count,
            dispatch,
            activation_timeout_ms,
        );
        if let Some(obj) = res.as_object_mut() {
            if let Some(idx) = element_index {
                obj.insert("element".to_string(), json!(idx));
            }
            if let Some(eid) = element_id {
                obj.insert("element_id".to_string(), json!(eid));
            }
        }
        res
    }
}
