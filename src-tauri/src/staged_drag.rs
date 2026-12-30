//! Native screenshot drags use staged files or fulfill AppKit file promises.
use base64::{engine::general_purpose::STANDARD, Engine};
use std::ffi::{c_char, c_void, CStr, CString};
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::ptr::NonNull;
use tauri::ipc::Channel;

const MAX_DRAG_BYTES: u64 = 64 * 1024 * 1024;

extern "C" {
    fn syncshot_drag_press_id(press: *mut u32) -> bool;
    fn syncshot_load_drag_data(path: *const c_char) -> *mut c_void;
    fn syncshot_release_drag_data(data: *mut c_void);
    fn syncshot_begin_staged_drag(
        view: *mut c_void,
        path: *const c_char,
        data: *mut c_void,
        icon: *const u8,
        icon_length: usize,
        expected_press: u32,
        completion: *mut c_void,
    ) -> bool;
    fn syncshot_begin_promised_drag(
        view: *mut c_void,
        url: *const c_char,
        filename: *const c_char,
        generation: u64,
        icon: *const u8,
        icon_length: usize,
        expected_press: u32,
        completion: *mut c_void,
    ) -> bool;
    fn syncshot_complete_drag_promise(context: *mut c_void, bytes: *const u8, length: usize);
}

// The pointer owns an immutable NSData object. Foundation retains/releases it
// safely across the preparation worker and the AppKit main thread.
struct PreparedData(NonNull<c_void>);
unsafe impl Send for PreparedData {}

impl PreparedData {
    fn as_ptr(&self) -> *mut c_void {
        self.0.as_ptr()
    }
}

impl Drop for PreparedData {
    fn drop(&mut self) {
        unsafe { syncshot_release_drag_data(self.as_ptr()) };
    }
}

#[no_mangle]
unsafe extern "C" fn syncshot_drag_ended(context: *mut c_void, dropped: bool) {
    let channel = Box::from_raw(context.cast::<Channel<bool>>());
    let _ = channel.send(dropped);
}

#[no_mangle]
unsafe extern "C" fn syncshot_fulfill_drag_promise(
    url: *const c_char,
    generation: u64,
    context: *mut c_void,
) {
    use crate::commands::{fetch_synced_image_bytes, remote_image_generation};
    // AppKit calls this on the dedicated promise operation queue. Keep that
    // operation alive through the write so its concurrency limit covers the
    // complete download and the receiver gets its completion on that queue.
    let url = CStr::from_ptr(url).to_string_lossy();
    let bytes = if remote_image_generation() == Ok(generation) {
        tauri::async_runtime::block_on(fetch_synced_image_bytes(&url)).ok()
    } else {
        None
    };
    let bytes = bytes.filter(|_| remote_image_generation() == Ok(generation));
    let (ptr, size) = bytes
        .as_ref()
        .map_or((std::ptr::null(), 0), |bytes| (bytes.as_ptr(), bytes.len()));
    syncshot_complete_drag_promise(context, ptr, size);
}

fn decode_drag_icon(icon: &str) -> Vec<u8> {
    icon.strip_prefix("data:image/png;base64,")
        .filter(|encoded| encoded.len() <= 64 * 1024)
        .and_then(|encoded| STANDARD.decode(encoded).ok())
        .unwrap_or_default()
}

fn load_staged_file(path: &Path) -> Result<(CString, Option<PreparedData>), String> {
    let temp = std::env::temp_dir()
        .canonicalize()
        .map_err(|error| error.to_string())?;
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    let parent = path.parent().and_then(|parent| parent.canonicalize().ok());
    if parent.as_ref() != Some(&temp)
        || !(name.starts_with("syncshot-drag-") || name.starts_with("syncshot-cloud-"))
    {
        return Err("Expected a staged SyncShot drag file".into());
    }
    let path = temp.join(name);
    let metadata = path.symlink_metadata().map_err(|error| error.to_string())?;
    if !metadata.is_file() || metadata.len() == 0 {
        return Err("Drag image must be a nonempty regular file".into());
    }
    let path = CString::new(path.as_os_str().as_bytes()).map_err(|error| error.to_string())?;
    // Large local screenshots can still be dropped as files. Limit the
    // optional in-memory image representation, not the file itself.
    if metadata.len() > MAX_DRAG_BYTES {
        return Ok((path, None));
    }
    let data = NonNull::new(unsafe { syncshot_load_drag_data(path.as_ptr()) })
        .ok_or("Could not read the staged screenshot")?;
    Ok((path, Some(PreparedData(data))))
}

#[tauri::command]
pub fn staged_drag_press(window: tauri::WebviewWindow) -> Option<u32> {
    if window.label() != "main" {
        return None;
    }
    let mut press = 0;
    unsafe { syncshot_drag_press_id(&mut press) }.then_some(press)
}

#[tauri::command]
pub async fn start_staged_drag(
    window: tauri::WebviewWindow,
    path: String,
    icon: String,
    expected_press: u32,
    on_end: Channel<bool>,
) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("Screenshot drags start from the shelf".into());
    }
    let (path, data, icon) = tauri::async_runtime::spawn_blocking(move || {
        let (path, data) = load_staged_file(Path::new(&path))?;
        let icon = decode_drag_icon(&icon);
        Ok::<_, String>((path, data, icon))
    })
    .await
    .map_err(|error| error.to_string())??;

    begin_drag(window, on_end, move |view, completion| unsafe {
        syncshot_begin_staged_drag(
            view,
            path.as_ptr(),
            data.as_ref().map_or(std::ptr::null_mut(), PreparedData::as_ptr),
            icon.as_ptr(),
            icon.len(),
            expected_press,
            completion,
        )
    }).await
}

#[tauri::command]
pub async fn start_promised_drag(
    window: tauri::WebviewWindow,
    url: String,
    filename: String,
    icon: String,
    expected_press: u32,
    on_end: Channel<bool>,
) -> Result<bool, String> {
    use crate::commands::{remote_image_generation, validate_synced_image_url};
    if window.label() != "main" {
        return Err("Screenshot drags start from the shelf".into());
    }
    validate_synced_image_url(&url)?;
    if filename.starts_with('.') || filename.len() > 180 || !filename.contains('.') ||
        !filename.bytes().all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, b'.' | b'-' | b'_')) {
        return Err("Invalid screenshot name".into());
    }
    let url = CString::new(url).map_err(|error| error.to_string())?;
    let filename = CString::new(filename).map_err(|error| error.to_string())?;
    let generation = remote_image_generation()?;
    let icon = decode_drag_icon(&icon);
    begin_drag(window, on_end, move |view, completion| unsafe {
        syncshot_begin_promised_drag(view, url.as_ptr(), filename.as_ptr(), generation,
                                     icon.as_ptr(), icon.len(), expected_press, completion)
    }).await
}

async fn begin_drag(
    window: tauri::WebviewWindow,
    on_end: Channel<bool>,
    start: impl FnOnce(*mut c_void, *mut c_void) -> bool + Send + 'static,
) -> Result<bool, String> {
    let (tx, mut rx) = tauri::async_runtime::channel(1);
    window
        .with_webview(move |view| {
            let completion = Box::into_raw(Box::new(on_end));
            let started = start(view.inner().cast(), completion.cast());
            if !started {
                unsafe { drop(Box::from_raw(completion)) };
            }
            let _ = tx.try_send(started);
        })
        .map_err(|error| error.to_string())?;
    rx.recv().await.ok_or_else(|| "Shelf window closed".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn large_local_screenshot_remains_available_as_a_file() {
        let name = format!(
            "syncshot-drag-test-{}-{}.png",
            std::process::id(),
            crate::utils::get_timestamp().unwrap(),
        );
        let path = std::env::temp_dir().join(name);
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
            .unwrap();
        file.set_len(MAX_DRAG_BYTES + 1).unwrap();
        drop(file);

        let staged = load_staged_file(&path);
        std::fs::remove_file(&path).unwrap();
        assert!(staged.unwrap().1.is_none());
    }
}
