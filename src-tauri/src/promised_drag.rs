//! macOS lazy file delivery for a drag whose original is still downloading.
use std::ffi::{c_char, c_void, CStr, CString};
use std::io::Write;
use tauri::ipc::Channel;

extern "C" {
    fn syncshot_begin_file_promise(
        view: *mut c_void,
        url: *const c_char,
        name: *const c_char,
        completion: *mut c_void,
    ) -> bool;
}

#[no_mangle]
unsafe extern "C" fn syncshot_drag_ended(context: *mut c_void, dropped: bool) {
    let channel = Box::from_raw(context.cast::<Channel<bool>>());
    let _ = channel.send(dropped);
}

#[no_mangle]
unsafe extern "C" fn syncshot_write_promised_image(
    url: *const c_char,
    destination: *const c_char,
) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Ok(url) = CStr::from_ptr(url).to_str() else {
        return false;
    };
    let path = std::path::Path::new(std::ffi::OsStr::from_bytes(
        CStr::from_ptr(destination).to_bytes(),
    ));
    // Only AppKit calls this function; downloads finish before creating the file.
    let Ok(bytes) = tauri::async_runtime::block_on(crate::commands::fetch_synced_image_bytes(url))
    else {
        return false;
    };
    let Ok(mut file) = std::fs::File::create_new(path) else {
        return false;
    };
    if file.write_all(&bytes).is_ok() {
        return true;
    }
    drop(file);
    let _ = std::fs::remove_file(path);
    false
}

#[tauri::command]
pub async fn start_promised_drag(
    window: tauri::WebviewWindow,
    url: String,
    name: String,
    on_end: Channel<bool>,
) -> Result<(), String> {
    crate::commands::validate_synced_image_url(&url)?;
    let remote = CString::new(url).map_err(|e| e.to_string())?;
    let name = CString::new(format!(
        "SyncShot-{}",
        crate::commands::safe_synced_filename(&name)?
    ))
    .map_err(|e| e.to_string())?;
    window
        .with_webview(move |view| unsafe {
            let completion = Box::into_raw(Box::new(on_end)).cast();
            if !syncshot_begin_file_promise(
                view.inner().cast(),
                remote.as_ptr(),
                name.as_ptr(),
                completion,
            ) {
                syncshot_drag_ended(completion, false);
            }
        })
        .map_err(|e| e.to_string())
}
