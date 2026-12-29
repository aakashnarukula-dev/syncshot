//! Native drags publish only staged local data to AppKit.
use base64::{engine::general_purpose::STANDARD, Engine};
use std::ffi::{c_char, c_void, CString};
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::ptr::NonNull;
use tauri::ipc::Channel;

const MAX_DRAG_BYTES: u64 = 64 * 1024 * 1024;

extern "C" {
    fn syncshot_load_drag_data(path: *const c_char) -> *mut c_void;
    fn syncshot_release_drag_data(data: *mut c_void);
    fn syncshot_begin_staged_drag(
        view: *mut c_void,
        path: *const c_char,
        data: *mut c_void,
        icon: *const u8,
        icon_length: usize,
        completion: *mut c_void,
    ) -> bool;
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

fn load_staged_file(path: &Path) -> Result<(CString, PreparedData), String> {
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
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_DRAG_BYTES {
        return Err("Drag image must be a regular file no larger than 64 MB".into());
    }
    let path = CString::new(path.as_os_str().as_bytes()).map_err(|error| error.to_string())?;
    let data = NonNull::new(unsafe { syncshot_load_drag_data(path.as_ptr()) })
        .ok_or("Could not read the staged screenshot")?;
    Ok((path, PreparedData(data)))
}

#[tauri::command]
pub async fn start_staged_drag(
    window: tauri::WebviewWindow,
    path: String,
    icon: String,
    on_end: Channel<bool>,
) -> Result<bool, String> {
    if window.label() != "main" {
        return Err("Screenshot drags start from the shelf".into());
    }
    let (path, data, icon) = tauri::async_runtime::spawn_blocking(move || {
        let (path, data) = load_staged_file(Path::new(&path))?;
        let icon = icon
            .strip_prefix("data:image/png;base64,")
            .filter(|encoded| encoded.len() <= 64 * 1024)
            .and_then(|encoded| STANDARD.decode(encoded).ok())
            .unwrap_or_default();
        Ok::<_, String>((path, data, icon))
    })
    .await
    .map_err(|error| error.to_string())??;

    let (tx, mut rx) = tauri::async_runtime::channel(1);
    window
        .with_webview(move |view| unsafe {
            let completion = Box::into_raw(Box::new(on_end));
            let started = syncshot_begin_staged_drag(
                view.inner().cast(),
                path.as_ptr(),
                data.as_ptr(),
                icon.as_ptr(),
                icon.len(),
                completion.cast(),
            );
            if !started {
                drop(Box::from_raw(completion));
            }
            let _ = tx.try_send(started);
        })
        .map_err(|error| error.to_string())?;
    rx.recv().await.ok_or_else(|| "Shelf window closed".into())
}
