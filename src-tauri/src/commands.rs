//! Tauri commands module

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use tauri::AppHandle;

use crate::clipboard::{copy_image_bytes_to_clipboard, copy_image_to_clipboard};
use crate::image::{
    copy_screenshot_to_dir, crop_image, save_base64_image, save_base64_image_to_path, CropRegion,
};
use crate::screenshot::{
    capture_all_monitors as capture_monitors, capture_primary_monitor, MonitorShot,
};
use crate::utils::{generate_filename, get_desktop_path, get_syncshot_dir_path};
use std::fs;

// Serializes SyncShot's own captures. macOS also uses screencapture for
// recordings and its Screenshot toolbar, which can stay open independently.
static SCREENCAPTURE_LOCK: Mutex<()> = Mutex::new(());

/// Newest-first index for the rail's cache directory. The rail polls for new
/// captures, but most polls see an unchanged directory; re-statting thousands
/// of old files on every one of those polls was needless blocking I/O.
struct ScreenshotDirIndex {
    modified: std::time::SystemTime,
    files: Vec<IndexedScreenshotPath>,
}

#[derive(Clone)]
struct IndexedScreenshotPath {
    path: PathBuf,
    modified: std::time::SystemTime,
}

// Keep a separate index per source. The rail can safely combine the private
// SyncShot cache with a user's pre-existing Desktop library without rescanning
// thousands of files every polling interval.
static SCREENSHOT_DIR_INDEX: OnceLock<Mutex<HashMap<PathBuf, ScreenshotDirIndex>>> =
    OnceLock::new();

fn screenshot_index_cache() -> &'static Mutex<HashMap<PathBuf, ScreenshotDirIndex>> {
    SCREENSHOT_DIR_INDEX.get_or_init(|| Mutex::new(HashMap::new()))
}

fn directory_modified(path: &std::path::Path) -> Result<std::time::SystemTime, String> {
    fs::metadata(path)
        .map_err(|e| format!("Failed to stat dir: {e}"))?
        .modified()
        .map_err(|e| format!("Failed to read dir modification time: {e}"))
}

fn is_screenshot_extension(ext: &str) -> bool {
    matches!(
        ext,
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "heic" | "heif"
    )
}

fn scan_screenshot_paths(path: &std::path::Path) -> Result<Vec<IndexedScreenshotPath>, String> {
    let entries = fs::read_dir(path).map_err(|e| format!("Failed to read dir: {e}"))?;
    let mut files: Vec<IndexedScreenshotPath> = Vec::new();
    for entry in entries.flatten() {
        let p = entry.path();
        let ext = p
            .extension()
            .and_then(|e| e.to_str())
            .map(|s| s.to_lowercase())
            .unwrap_or_default();
        if !is_screenshot_extension(&ext) {
            continue;
        }
        // One metadata() call answers both is_file and mtime (the old
        // p.is_file() was a second redundant stat per entry).
        let Ok(meta) = entry.metadata() else {
            continue;
        };
        if !meta.is_file() {
            continue;
        }
        files.push(IndexedScreenshotPath {
            path: p,
            modified: meta.modified().unwrap_or(std::time::SystemTime::UNIX_EPOCH),
        });
    }
    files.sort_by_key(|entry| std::cmp::Reverse(entry.modified));
    Ok(files)
}

fn indexed_screenshot_paths(path: &std::path::Path) -> Result<Vec<IndexedScreenshotPath>, String> {
    let modified = directory_modified(path)?;
    if let Ok(cache) = screenshot_index_cache().lock() {
        if let Some(index) = cache.get(path) {
            if index.modified == modified {
                return Ok(index.files.clone());
            }
        }
    }

    let files = scan_screenshot_paths(path)?;
    // Read the timestamp after the scan so an add/delete during the scan makes
    // the next poll rebuild rather than trusting a half-old index.
    let indexed_modified = directory_modified(path)?;
    if let Ok(mut cache) = screenshot_index_cache().lock() {
        cache.insert(
            path.to_path_buf(),
            ScreenshotDirIndex {
                modified: indexed_modified,
                files: files.clone(),
            },
        );
    }
    Ok(files)
}

/// Merge a small set of metadata-only indexes. Image bytes remain lazy: the
/// webview requests them only for the virtualized tiles in its viewport.
fn indexed_screenshot_paths_from_dirs(dirs: Vec<String>) -> Result<Vec<PathBuf>, String> {
    let mut seen = HashSet::new();
    let mut files = Vec::new();
    for dir in dirs {
        let path = PathBuf::from(dir);
        if !path.exists() || !seen.insert(path.clone()) {
            continue;
        }
        files.extend(indexed_screenshot_paths(&path)?);
    }
    files.sort_by_key(|entry| std::cmp::Reverse(entry.modified));
    Ok(files.into_iter().map(|entry| entry.path).collect())
}

/// Resolve local display sources without relying on frontend startup state.
/// The active capture root and Desktop are both display sources; duplicate
/// paths are removed by the merged index. Desktop files remain read-only in
/// the frontend and are never used for capture backfill.
fn screenshot_source_dirs(primary_dir: String) -> Result<Vec<String>, String> {
    Ok(vec![primary_dir, get_desktop_path()?])
}

/// Quick capture of primary monitor
#[tauri::command]
pub async fn capture_once(
    app_handle: AppHandle,
    save_dir: String,
    copy_to_clip: bool,
) -> Result<String, String> {
    let screenshot_path = capture_primary_monitor(app_handle).await?;
    let screenshot_path_str = screenshot_path.to_string_lossy().to_string();

    // Multi-MB file copy + (optionally) a full read + pasteboard write —
    // blocking work, off the async runtime.
    tauri::async_runtime::spawn_blocking(move || {
        let saved_path = copy_screenshot_to_dir(&screenshot_path_str, &save_dir)?;
        if copy_to_clip {
            copy_image_to_clipboard(&saved_path)?;
        }
        Ok(saved_path)
    })
    .await
    .map_err(|e| format!("Capture task failed: {}", e))?
}

/// Capture all monitors with geometry info
#[tauri::command]
pub async fn capture_all_monitors(
    _app_handle: AppHandle,
    save_dir: String,
) -> Result<Vec<MonitorShot>, String> {
    // xcap capture + PNG encode per monitor: seconds of CPU on retina displays.
    tauri::async_runtime::spawn_blocking(move || capture_monitors(&save_dir))
        .await
        .map_err(|e| format!("Capture task failed: {}", e))?
}

/// Crop a region from a screenshot
#[tauri::command]
pub async fn capture_region(
    screenshot_path: String,
    x: u32,
    y: u32,
    width: u32,
    height: u32,
    save_dir: String,
) -> Result<String, String> {
    let region = CropRegion {
        x,
        y,
        width,
        height,
    };
    // Full-res decode + crop + encode: 1–3s on a retina screenshot.
    tauri::async_runtime::spawn_blocking(move || crop_image(&screenshot_path, region, &save_dir))
        .await
        .map_err(|e| format!("Crop task failed: {}", e))?
}

/// Save a native screenshot file to the user's save dir and optionally copy to clipboard
#[tauri::command]
pub async fn save_native_screenshot(
    app: AppHandle,
    source_path: String,
    save_dir: String,
    copy_to_clip: bool,
) -> Result<String, String> {
    let saved_path = tauri::async_runtime::spawn_blocking(move || {
        let saved_path = copy_screenshot_to_dir(&source_path, &save_dir)?;
        if copy_to_clip {
            copy_image_to_clipboard(&saved_path)?;
        }
        Ok::<String, String>(saved_path)
    })
    .await
    .map_err(|e| format!("Save task failed: {}", e))??;
    // Notify the webview so the Firebase sync engine can upload this capture.
    // (The publisher dedupes by sha256, so a spurious emit is harmless.)
    use tauri::Emitter;
    let _ = app.emit("new-screenshot", saved_path.clone());
    Ok(saved_path)
}

/// Rename a locally-captured screenshot cache file so it carries its Firestore
/// doc id (`{docId}.<ext>`, SAME directory, extension preserved). Captures land
/// as `shot_{ts}.png` (no embedded id); once published we adopt the doc-id name
/// so the pill column's local file resolves its cloud doc straight from the
/// filename (`cacheDocId`) — copy-link, the render fallback and tap-open all
/// work. We RENAME (not copy) so there is exactly ONE cache file: a second
/// `{docId}.png` alongside `shot_{ts}.png` would double the tile, since the
/// column polls the cache dir. Idempotent: a file already named `{docId}.<ext>`
/// is returned unchanged. Returns the new absolute path.
#[tauri::command]
pub async fn rename_screenshot_to_doc_id(path: String, doc_id: String) -> Result<String, String> {
    let src = PathBuf::from(&path);
    if !src.exists() {
        return Err(format!("Screenshot file not found: {}", path));
    }
    // Defensive: a Firestore auto id is already [A-Za-z0-9], but strip anything
    // else so the doc id can never escape the cache dir via the filename.
    let stem: String = doc_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .collect();
    if stem.is_empty() {
        return Err("Invalid doc id for cache filename".to_string());
    }
    let ext = src
        .extension()
        .and_then(|e| e.to_str())
        .filter(|e| !e.is_empty())
        .unwrap_or("png")
        .to_string();
    let dir = src
        .parent()
        .ok_or_else(|| "Screenshot path has no parent directory".to_string())?;
    let dest = dir.join(format!("{}.{}", stem, ext));
    if dest == src {
        return Ok(path);
    }
    fs::rename(&src, &dest).map_err(|e| format!("Failed to rename screenshot: {}", e))?;
    Ok(dest.to_string_lossy().into_owned())
}

/// Sanitize a supplied name into a safe filename for the local cache; fall back
/// to a generated one if it sanitizes to empty. Pure (no I/O) so it can be unit
/// tested without touching the filesystem or clipboard.
pub(crate) fn safe_synced_filename(name: &str) -> Result<String, String> {
    let safe: String = name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '.' || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect();
    if safe.is_empty() {
        generate_filename("synced", "png")
    } else {
        Ok(safe)
    }
}

/// Pick the cache filename for a synced image: sanitize the requested name, then
/// force its extension to match the image type SNIFFED from the actual bytes.
/// The receive path passes `{docId}.png` for everything, but a phone's bytes are
/// often JPEG/WEBP/HEIC — saving under the true extension is what gives the file
/// a real Finder/QuickLook preview. Falls back to the sanitized name when the
/// format isn't recognized.
fn synced_filename_for(name: &str, bytes: &[u8]) -> Result<String, String> {
    let safe = safe_synced_filename(name)?;
    match crate::image::detect_image_kind(bytes) {
        Some(kind) => {
            let mut p = PathBuf::from(&safe);
            p.set_extension(kind.extension());
            Ok(p.to_string_lossy().into_owned())
        }
        None => Ok(safe),
    }
}

fn numbered_filename(name: &str, index: usize) -> String {
    if index == 0 {
        return name.to_string();
    }
    let path = Path::new(name);
    let stem = path
        .file_stem()
        .and_then(|value| value.to_str())
        .filter(|value| !value.is_empty())
        .unwrap_or("SyncShot");
    match path.extension().and_then(|value| value.to_str()) {
        Some(extension) if !extension.is_empty() => format!("{stem} ({index}).{extension}"),
        _ => format!("{stem} ({index})"),
    }
}

/// Write a downloaded image without replacing an existing user file. Using
/// create_new closes the race between checking a filename and creating it.
fn write_image_to_directory(
    directory: &Path,
    requested_name: &str,
    bytes: &[u8],
) -> Result<PathBuf, String> {
    fs::create_dir_all(directory)
        .map_err(|e| format!("Failed to create download directory: {e}"))?;
    let safe_name = synced_filename_for(requested_name, bytes)?;
    for index in 0..10_000 {
        let path = directory.join(numbered_filename(&safe_name, index));
        match fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(mut file) => {
                if let Err(error) = file.write_all(bytes) {
                    drop(file);
                    let _ = fs::remove_file(&path);
                    return Err(format!("Failed to write downloaded image: {error}"));
                }
                return Ok(path);
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(format!("Failed to create downloaded image: {error}")),
        }
    }
    Err("Too many files with the same name in Downloads".to_string())
}

const MAX_SYNCED_IMAGE_BYTES: u64 = 64 * 1024 * 1024;
// Keep recent originals and thumbnails hot without retaining pages of full-size images.
const MAX_REMOTE_IMAGE_CACHE_BYTES: usize = 24 * 1024 * 1024;
const MAX_REMOTE_IMAGE_CACHE_ENTRIES: usize = 32;

/// Full-resolution cloud images are never persisted on Mac. Keep only a tiny
/// process-memory LRU so opening and copying the same screenshot share the
/// bytes instead of issuing two Firebase downloads. The cache disappears when
/// SyncShot exits and versioned URLs ensure an edit never reuses stale bytes.
#[derive(Default)]
struct RemoteImageMemoryCache {
    entries: VecDeque<(String, bytes::Bytes)>,
    // Non-owning references only. The drag cache still owns file deletion.
    staged: VecDeque<(String, StagedImage)>,
    bytes: usize,
    generation: u64,
}

#[derive(Clone)]
struct StagedImage {
    path: PathBuf,
    metadata: fs::Metadata,
}

impl StagedImage {
    fn unchanged(&self, metadata: &fs::Metadata) -> bool {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            if self.metadata.dev() != metadata.dev() || self.metadata.ino() != metadata.ino() {
                return false;
            }
        }
        metadata.is_file()
            && metadata.len() == self.metadata.len()
            && metadata.modified().is_ok_and(|time| self.metadata.modified().ok() == Some(time))
    }

    fn read(self) -> Option<bytes::Bytes> {
        use std::io::Read;
        if !self.unchanged(&fs::symlink_metadata(&self.path).ok()?) {
            return None;
        }
        let mut file = fs::File::open(&self.path).ok()?;
        if !self.unchanged(&file.metadata().ok()?) {
            return None;
        }
        let mut content = vec![0; self.metadata.len() as usize];
        file.read_exact(&mut content).ok()?;
        self.unchanged(&file.metadata().ok()?).then(|| content.into())
    }
}

fn remember_staged_image(url: String, path: &Path, generation: u64) {
    let Ok(metadata) = fs::symlink_metadata(path) else { return };
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_SYNCED_IMAGE_BYTES {
        return;
    }
    let Ok(mut cache) = remote_image_memory_cache().lock() else { return };
    if cache.generation != generation {
        return;
    }
    cache.staged.retain(|(key, _)| *key != url);
    cache.staged.push_back((url, StagedImage { path: path.into(), metadata }));
    if cache.staged.len() > MAX_REMOTE_IMAGE_CACHE_ENTRIES {
        cache.staged.pop_front();
    }
}

async fn read_staged_image(url: &str, generation: u64) -> Option<bytes::Bytes> {
    let staged = {
        let cache = remote_image_memory_cache().lock().ok()?;
        if cache.generation != generation {
            return None;
        }
        cache.staged.iter().find(|(key, _)| key == url)?.1.clone()
    };
    tauri::async_runtime::spawn_blocking(move || staged.read()).await.ok()?
}

static REMOTE_IMAGE_MEMORY_CACHE: OnceLock<Mutex<RemoteImageMemoryCache>> = OnceLock::new();

fn remote_image_memory_cache() -> &'static Mutex<RemoteImageMemoryCache> {
    REMOTE_IMAGE_MEMORY_CACHE.get_or_init(|| Mutex::new(RemoteImageMemoryCache::default()))
}

fn remote_image_generation() -> Result<u64, String> {
    remote_image_memory_cache()
        .lock()
        .map(|cache| cache.generation)
        .map_err(|_| "Image cache unavailable".into())
}

fn cached_remote_image(url: &str) -> Option<bytes::Bytes> {
    let mut cache = remote_image_memory_cache().lock().ok()?;
    let index = cache.entries.iter().position(|(key, _)| key == url)?;
    let entry = cache.entries.remove(index)?;
    let bytes = entry.1.clone();
    cache.entries.push_back(entry);
    Some(bytes)
}

fn cache_remote_image(url: &str, bytes: &bytes::Bytes, generation: u64) -> Result<(), String> {
    let mut cache = remote_image_memory_cache()
        .lock()
        .map_err(|_| "Image cache unavailable")?;
    if generation != cache.generation {
        return Err("Screenshot account session changed".into());
    }
    if bytes.len() > MAX_REMOTE_IMAGE_CACHE_BYTES {
        return Ok(());
    }
    if let Some(index) = cache.entries.iter().position(|(key, _)| key == url) {
        if let Some((_, old)) = cache.entries.remove(index) {
            cache.bytes = cache.bytes.saturating_sub(old.len());
        }
    }
    cache.entries.push_back((url.to_owned(), bytes.clone()));
    cache.bytes += bytes.len();
    while cache.entries.len() > MAX_REMOTE_IMAGE_CACHE_ENTRIES
        || cache.bytes > MAX_REMOTE_IMAGE_CACHE_BYTES
    {
        if let Some((_, old)) = cache.entries.pop_front() {
            cache.bytes = cache.bytes.saturating_sub(old.len());
        } else {
            break;
        }
    }
    Ok(())
}

fn synced_image_http_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .connect_timeout(std::time::Duration::from_secs(3))
            // Don't abort a progressing original just because the network is slow.
            .read_timeout(std::time::Duration::from_secs(8))
            .timeout(std::time::Duration::from_secs(90))
            .build()
            .expect("valid SyncShot HTTP client")
    })
}

// A drag may stage a hard link to an old screenshot. Its inode's creation
// time belongs to the original, so use the staging timestamp in the filename.
fn drag_materialization_time(name: &str) -> Option<std::time::SystemTime> {
    use std::time::{Duration, UNIX_EPOCH};
    let age = if let Some(name) = name.strip_prefix("syncshot-cloud-") {
        Duration::from_millis(name.split_once('-')?.0.parse().ok()?)
    } else {
        let name = name.strip_prefix("syncshot-drag-")?;
        Duration::from_nanos(name.split_once('.')?.0.parse().ok()?)
    };
    UNIX_EPOCH.checked_add(age)
}

/// Called on a worker after recipients have had time to finish reading an
/// earlier process's drops. Never sweep files staged by the current process.
pub fn cleanup_temporary_cloud_materializations(started_at: std::time::SystemTime) {
    let Ok(entries) = fs::read_dir(std::env::temp_dir()) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !name.starts_with("syncshot-cloud-") && !name.starts_with("syncshot-drag-") {
            continue;
        }
        let Ok(metadata) = fs::symlink_metadata(entry.path()) else { continue };
        if !metadata.is_file() {
            continue;
        }
        // Legacy cloud drags used UUID filenames instead of timestamps.
        let staged = drag_materialization_time(name).or_else(|| metadata.created().ok());
        if staged.is_some_and(|staged| staged < started_at) {
            let _ = fs::remove_file(entry.path());
        }
    }
}

pub(crate) fn validate_synced_image_url(url: &str) -> Result<(), String> {
    let parsed = reqwest::Url::parse(url).map_err(|e| format!("Invalid image URL: {e}"))?;
    let host = parsed.host_str().unwrap_or_default();
    if parsed.scheme() != "https"
        || !matches!(
            host,
            "firebasestorage.googleapis.com" | "storage.googleapis.com"
        )
    {
        return Err("Only Firebase Storage HTTPS image URLs are allowed".to_string());
    }
    Ok(())
}

/// One download per URL at a time. A rail warm-up and a drag of the same tile
/// used to download the same full image twice in parallel, halving bandwidth
/// for the one the user is waiting on; the second caller now waits for the
/// first and reads the memory cache.
fn remote_image_download_lock(url: &str) -> std::sync::Arc<tauri::async_runtime::Mutex<()>> {
    static LOCKS: OnceLock<
        Mutex<HashMap<String, std::sync::Arc<tauri::async_runtime::Mutex<()>>>>,
    > = OnceLock::new();
    let mut locks = LOCKS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    // Drop locks nobody is holding or waiting on so the map stays small.
    locks.retain(|_, lock| std::sync::Arc::strong_count(lock) > 1);
    locks.entry(url.to_owned()).or_default().clone()
}

pub(crate) async fn fetch_synced_image_bytes(url: &str) -> Result<bytes::Bytes, String> {
    validate_synced_image_url(url)?;
    let generation = remote_image_memory_cache()
        .lock()
        .map_err(|_| "Image cache unavailable")?
        .generation;
    if let Some(bytes) = cached_remote_image(url) {
        return Ok(bytes);
    }
    let lock = remote_image_download_lock(url);
    let _download = lock.lock().await;
    if generation != remote_image_generation()? {
        return Err("Screenshot account session changed".into());
    }
    if let Some(bytes) = cached_remote_image(url) {
        return Ok(bytes);
    }
    // A completed drag file is the same versioned original. Read it on a
    // worker, or fall back to Storage if the tile released or changed it.
    if let Some(bytes) = read_staged_image(url, generation).await {
        cache_remote_image(url, &bytes, generation)?;
        capture_diagnostic("image-source staged");
        return Ok(bytes);
    }
    if generation != remote_image_generation()? {
        return Err("Screenshot account session changed".into());
    }
    let started = std::time::Instant::now();
    let resp = synced_image_http_client()
        .get(url)
        .send()
        .await
        .map_err(|e| format!("Failed to fetch synced image: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "Failed to fetch synced image: HTTP {}",
            resp.status()
        ));
    }
    if resp.content_length().unwrap_or(0) > MAX_SYNCED_IMAGE_BYTES {
        return Err("Synced image exceeds the 64 MB safety limit".to_string());
    }
    let bytes = resp
        .bytes()
        .await
        .map_err(|e| format!("Failed to read synced image body: {e}"))?;
    if bytes.len() as u64 > MAX_SYNCED_IMAGE_BYTES {
        return Err("Synced image exceeds the 64 MB safety limit".to_string());
    }
    cache_remote_image(url, &bytes, generation)?;
    capture_diagnostic(&format!(
        "image-download ms={} kb={}",
        started.elapsed().as_millis(),
        bytes.len() / 1024
    ));
    Ok(bytes)
}

/// Drop all preloaded cloud bytes (sign-out/app teardown). The cache is RAM
/// only, but clearing it at the account boundary prevents cross-user reuse.
#[tauri::command]
pub fn clear_remote_image_cache() {
    if let Ok(mut cache) = remote_image_memory_cache().lock() {
        cache.entries.clear();
        cache.staged.clear();
        cache.bytes = 0;
        cache.generation = cache.generation.wrapping_add(1);
    }
}

/// Copy a Firebase screenshot straight from memory to NSPasteboard. No cache
/// file is created, so cross-device auto-copy stays cloud-only.
#[tauri::command]
pub async fn copy_remote_image_to_clipboard(
    window: tauri::WebviewWindow,
    url: String,
    expected_revision: Option<i64>,
    sync_owner: Option<String>,
    sync_hash: Option<String>,
) -> Result<bool, String> {
    #[cfg(target_os = "macos")]
    let direct_copy = {
        use tauri::Manager;
        let receiver = window.state::<crate::local_transfer::LocalReceiver>();
        sync_owner.and_then(|owner| receiver.delivery_session(&owner)).zip(sync_hash)
    };
    #[cfg(target_os = "macos")]
    if direct_copy.as_ref().is_some_and(|(session, hash)| session.already_handled(hash)) {
        return Ok(false);
    }
    let bytes = fetch_synced_image_bytes(&url).await?;
    tauri::async_runtime::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        {
            if let Some((session, hash)) = direct_copy {
                return session.copy(&hash, &bytes, expected_revision);
            }
            crate::clipboard::write_image_to_clipboard(&bytes, expected_revision)
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = (window, expected_revision, sync_owner, sync_hash);
            copy_image_bytes_to_clipboard(&bytes).map(|_| true)
        }
    })
    .await
    .map_err(|e| format!("Clipboard task failed: {e}"))?
}

#[tauri::command]
pub fn clipboard_revision() -> Option<i64> {
    #[cfg(target_os = "macos")]
    {
        let count = objc2::rc::autoreleasepool(|_| crate::clipboard::pasteboard_change_count());
        (count >= 0).then_some(count)
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

/// Remove an incomplete transfer on every error path, including cancellation.
struct PartialDragFile(PathBuf);

impl Drop for PartialDragFile {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

#[tauri::command]
pub async fn download_temporary_image(url: String, name: String) -> Result<String, String> {
    stream_temporary_image(url, name, None).await
}

type DragTransfers = Mutex<HashMap<u32, tokio::sync::oneshot::Sender<()>>>;

fn drag_transfers() -> &'static DragTransfers {
    static TRANSFERS: OnceLock<DragTransfers> = OnceLock::new();
    TRANSFERS.get_or_init(Mutex::default)
}

#[tauri::command]
pub fn cancel_drag_image(id: u32) {
    if let Some(cancel) = drag_transfers().lock().unwrap_or_else(|e| e.into_inner()).remove(&id) {
        let _ = cancel.send(());
    }
}

/// A channel belongs to one tile request, even when a rapid reversal
/// creates another request for the same file. Never cancel an editor save.
#[tauri::command]
pub async fn stage_drag_image(
    url: String,
    name: String,
    progress: tauri::ipc::Channel<u8>,
) -> Result<String, String> {
    let id = progress.id();
    let (cancel, cancelled) = tokio::sync::oneshot::channel();
    drag_transfers().lock().map_err(|_| "Drag queue unavailable")?.insert(id, cancel);
    // Acknowledge registration so an already unmounted tile can cancel.
    let _ = progress.send(0);
    let result = tokio::select! {
        biased;
        _ = cancelled => Err("Drag preparation cancelled".into()),
        result = stream_temporary_image(url, name, Some(&progress)) => result,
    };
    drag_transfers().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    result
}

/// Stream directly to disk. The last part of the reveal belongs to the
/// completed file, including flush, name validation and atomic publication.
async fn stream_temporary_image(
    url: String,
    name: String,
    progress: Option<&tauri::ipc::Channel<u8>>,
) -> Result<String, String> {
    use tokio::io::AsyncWriteExt;
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    validate_synced_image_url(&url)?;
    let generation = remote_image_generation()?;
    let stamp = crate::utils::get_timestamp()?;
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    let prefix = format!("syncshot-cloud-{stamp}-{}-{sequence}", std::process::id());
    let directory = std::env::temp_dir();
    let partial = directory.join(format!("{prefix}.part"));
    // Serialize only the same original. A foreground open either joins
    // this stream or provides its already downloaded buffer to the drag.
    let lock = remote_image_download_lock(&url);
    let _download = lock.lock().await;
    if generation != remote_image_generation()? {
        return Err("Screenshot account session changed".into());
    }
    let mut cached = cached_remote_image(&url);
    let mut response = if cached.is_some() {
        None
    } else {
        Some(synced_image_http_client()
            .get(&url)
            .send()
            .await
            .and_then(reqwest::Response::error_for_status)
            .map_err(|_| "Could not download the screenshot".to_string())?)
    };
    let total = response.as_ref().and_then(reqwest::Response::content_length).filter(|&n| n > 0);
    if total.unwrap_or(0) > MAX_SYNCED_IMAGE_BYTES {
        return Err("Synced image exceeds the 64 MB safety limit".into());
    }
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(&partial).map_err(|error| error.to_string())?;
    let partial = PartialDragFile(partial);
    let mut file = tokio::fs::File::from_std(file);
    let mut size = 0;
    let mut last_percent = 0;
    let mut header = Vec::with_capacity(64);
    loop {
        let chunk = match response.as_mut() {
            Some(stream) => stream.chunk().await.map_err(|_| "Screenshot transfer was interrupted")?,
            None => cached.take(),
        };
        let Some(bytes) = chunk else { break };
        size += bytes.len() as u64;
        if size > MAX_SYNCED_IMAGE_BYTES {
            return Err("Synced image exceeds the 64 MB safety limit".into());
        }
        if remote_image_generation()? != generation {
            return Err("Screenshot account session changed".into());
        }
        let remaining = 64 - header.len();
        header.extend_from_slice(&bytes[..bytes.len().min(remaining)]);
        file.write_all(&bytes).await.map_err(|error| error.to_string())?;
        if let (Some(channel), Some(total)) = (progress, total) {
            let percent = ((size * 95 / total).min(95)) as u8;
            if percent >= last_percent + 5 {
                let _ = channel.send(percent);
                last_percent = percent;
            }
        }
    }
    if size == 0 {
        return Err("The screenshot file is empty".into());
    }
    file.flush().await.map_err(|error| error.to_string())?;
    drop(file);
    let name = synced_filename_for(&name, &header)?;
    let destination = directory.join(format!("{prefix}-{name}"));
    if remote_image_generation()? != generation {
        return Err("Screenshot account session changed".into());
    }
    // Both names are in the temp directory. Linking publishes the complete
    // file without ever replacing another file at the destination.
    fs::hard_link(&partial.0, &destination).map_err(|error| error.to_string())?;
    remember_staged_image(url, &destination, generation);
    Ok(destination.to_string_lossy().into_owned())
}

/// A drag owns its file independently of capture upload/deletion and tile remounts.
#[tauri::command]
pub async fn prepare_local_drag_image(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let source = std::path::Path::new(&path);
        let extension = source.extension().and_then(|s| s.to_str()).unwrap_or("png");
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| e.to_string())?
            .as_nanos();
        let destination = std::env::temp_dir().join(format!("syncshot-drag-{unique}.{extension}"));
        // A hard link is instantaneous and retains the inode after upload unlinks
        // the staging name. Fall back to a copy for cross-filesystem sources.
        if fs::hard_link(source, &destination).is_err() {
            fs::copy(source, &destination).map_err(|e| format!("Could not prepare drag: {e}"))?;
        }
        Ok(destination.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| format!("Drag preparation failed: {e}"))?
}

/// Save a full-resolution screenshot to the user's Downloads directory. Cloud
/// images reuse the bounded RAM cache warmed by the rail; local staging images
/// are read directly. Exactly one source must be supplied.
#[tauri::command]
pub async fn save_image_to_downloads(
    path: Option<String>,
    url: Option<String>,
    name: String,
) -> Result<String, String> {
    let bytes = match (path, url) {
        (None, Some(url)) => fetch_synced_image_bytes(&url).await?,
        (Some(path), None) => tauri::async_runtime::spawn_blocking(move || {
            fs::read(&path).map_err(|e| format!("Failed to read {path}: {e}"))
        })
        .await
        .map_err(|e| format!("Download read task failed: {e}"))??
        .into(),
        _ => return Err("Exactly one image source is required".to_string()),
    };
    let downloads =
        dirs::download_dir().ok_or_else(|| "Downloads directory is unavailable".to_string())?;
    tauri::async_runtime::spawn_blocking(move || {
        write_image_to_directory(&downloads, &name, &bytes)
            .map(|saved| saved.to_string_lossy().into_owned())
    })
    .await
    .map_err(|e| format!("Download write task failed: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "macos")]
    #[test]
    fn fullscreen_preview_survives_delayed_channel_and_ignores_invalid_buffers() {
        let mut preview = CapturePreview { channel: None, data_url: None };
        let ctx = std::ptr::from_mut(&mut preview).cast();
        let bytes = [0xff, 0xd8, 0xff];
        unsafe {
            receive_preview(ctx, std::ptr::null(), 3);
            receive_preview(ctx, bytes.as_ptr(), 0);
            assert!(preview.data_url.is_none());
            receive_preview(ctx, bytes.as_ptr(), bytes.len());
        }
        assert_eq!(preview.data_url.as_deref(), Some("data:image/jpeg;base64,/9j/"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn fast_png_preserves_original_pixels_separately_from_preview() {
        use std::os::unix::ffi::OsStrExt;
        let path = std::env::temp_dir().join(format!("syncshot-fidelity-{}.part", std::process::id()));
        let native = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
        let mut pixels = [0u8, 40, 240, 255, 99, 45, 15, 255];
        assert!(unsafe {
            syncshot_write_fullscreen_png(native.as_ptr(), pixels.as_mut_ptr(), 2, 1, std::ptr::null(), 0)
        });
        let png = fs::read(&path).unwrap();
        fs::remove_file(path).unwrap();
        let decoded = image::load_from_memory(&png).unwrap().to_rgba8();
        assert_eq!(decoded.dimensions(), (2, 1));
        assert_eq!(decoded.as_raw().as_slice(), pixels);
    }

    static CACHE_TEST: Mutex<()> = Mutex::new(());

    #[test]
    fn preview_reuses_complete_drag_and_drag_reuses_preview_without_network() {
        let _guard = CACHE_TEST.lock().unwrap();
        clear_remote_image_cache();
        let generation = remote_image_generation().unwrap();
        let url = "https://storage.googleapis.com/fixture?syncshotVersion=a";
        let bytes = bytes::Bytes::from_static(b"\x89PNG\r\n\x1a\nfixture");
        cache_remote_image(url, &bytes, generation).unwrap();
        tauri::async_runtime::block_on(async {
            let path = stream_temporary_image(url.into(), "fixture.png".into(), None).await.unwrap();
            assert_eq!(fs::read(&path).unwrap(), bytes.as_ref());
            assert!(read_staged_image(&url.replace("=a", "=b"), generation).await.is_none());
            {
                let mut cache = remote_image_memory_cache().lock().unwrap();
                cache.entries.clear();
                cache.bytes = 0;
            }
            assert_eq!(read_staged_image(url, generation).await.unwrap(), bytes);
            assert_eq!(fetch_synced_image_bytes(url).await.unwrap(), bytes);
            fs::write(&path, b"changed").unwrap();
            assert!(read_staged_image(url, generation).await.is_none());
            fs::remove_file(&path).unwrap();
            assert!(read_staged_image(url, generation).await.is_none());
            clear_remote_image_cache();
            assert!(remote_image_memory_cache().lock().unwrap().staged.is_empty());
            assert!(cached_remote_image(url).is_none());
        });
    }

    #[test]
    fn remote_cache_shares_image_buffers_and_evicts_by_bytes() {
        let _guard = CACHE_TEST.lock().unwrap();
        clear_remote_image_cache();
        let generation = remote_image_memory_cache().lock().unwrap().generation;
        let bytes = bytes::Bytes::from(vec![0; MAX_REMOTE_IMAGE_CACHE_BYTES / 2 + 1]);
        cache_remote_image("first", &bytes, generation).unwrap();
        assert_eq!(
            cached_remote_image("first").unwrap().as_ptr(),
            bytes.as_ptr()
        );

        cache_remote_image("second", &bytes, generation).unwrap();
        assert!(cached_remote_image("first").is_none());
        assert!(cached_remote_image("second").is_some());
        clear_remote_image_cache();
        assert!(cache_remote_image("old-session", &bytes, generation).is_err());
    }

    #[test]
    fn screen_permission_is_checked_again_after_grant_revocation_and_regrant() {
        use std::cell::Cell;
        let allowed = Cell::new(true);
        let checks = Cell::new(0);
        let requests = Cell::new(0);
        let capture = || {
            ensure_screen_recording_permission(
                || {
                    checks.set(checks.get() + 1);
                    allowed.get()
                },
                || {
                    requests.set(requests.get() + 1);
                    false
                },
            )
        };
        assert!(capture().is_ok());
        assert_eq!(requests.get(), 0);
        allowed.set(false); // Remove the app from Settings without relaunching.
        assert!(capture().unwrap_err().contains("permission"));
        assert_eq!(requests.get(), 1);
        assert!(capture().is_err()); // A denial must not suppress later requests.
        assert_eq!(requests.get(), 2);
        allowed.set(true);
        assert!(capture().is_ok());
        assert_eq!(checks.get(), 4);
        assert_eq!(requests.get(), 2);
    }

    #[test]
    fn confirmed_access_starts_capture_without_waiting_for_a_fresh_process() {
        assert_eq!(permission_plan(true, false), PermissionPlan::Granted);
        assert_eq!(permission_plan(true, true), PermissionPlan::Granted);
        assert_eq!(
            permission_plan(false, true),
            PermissionPlan::VerifyAlongside
        );
        assert_eq!(permission_plan(false, false), PermissionPlan::RequestFirst);
    }

    #[test]
    fn denied_alongside_check_stops_capture_and_discards_file() {
        let dir = std::env::temp_dir().join(format!("syncshot-perm-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("shot.png");
        fs::write(&path, b"x").unwrap();
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        let check = PermissionCheck(Some(std::thread::spawn(|| false)));
        let error = check.finish(&mut child, &path).unwrap_err();
        assert!(error.contains("permission"));
        assert!(child.try_wait().unwrap().is_some());
        assert!(!path.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn confirmed_alongside_check_keeps_capture_running() {
        let mut child = Command::new("sleep").arg("30").spawn().unwrap();
        let check = PermissionCheck(Some(std::thread::spawn(|| true)));
        assert!(check.finish(&mut child, Path::new("/nonexistent")).is_ok());
        assert!(child.try_wait().unwrap().is_none());
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn newly_granted_permission_allows_capture() {
        assert!(ensure_screen_recording_permission(|| false, || true).is_ok());
    }

    #[test]
    fn capture_failure_requests_access_revoked_during_picker() {
        use std::cell::Cell;
        let requested = Cell::new(false);
        let error = capture_failure(
            "",
            "Screenshot was cancelled or failed",
            || false,
            || {
                requested.set(true);
                false
            },
        );
        assert!(requested.get());
        assert!(error.contains("permission"));
        assert!(!error.contains("cancelled"));
    }

    #[test]
    fn capture_permission_error_recovers_even_when_preflight_is_stale() {
        use std::cell::Cell;
        let requested = Cell::new(false);
        let error = capture_failure(
            "Operation not AUTHORIZED",
            "Screenshot failed",
            || true,
            || {
                requested.set(true);
                false
            },
        );
        assert!(requested.get());
        assert!(error.contains("permission"));
    }

    #[test]
    fn cancelling_authorized_capture_does_not_request_permission() {
        let error = capture_failure(
            "",
            "Screenshot was cancelled or failed",
            || true,
            || panic!("Normal cancellation must not prompt for permission"),
        );
        assert_eq!(error, "Screenshot was cancelled or failed");
    }

    #[test]
    fn drag_copy_survives_upload_removing_capture() {
        let source =
            std::env::temp_dir().join(format!("syncshot-capture-test-{}.png", std::process::id()));
        std::fs::write(&source, b"captured image").unwrap();
        let prepared = tauri::async_runtime::block_on(super::prepare_local_drag_image(
            source.to_string_lossy().into_owned(),
        ))
        .unwrap();
        std::fs::remove_file(&source).unwrap();
        assert_eq!(std::fs::read(&prepared).unwrap(), b"captured image");
        std::fs::remove_file(prepared).unwrap();
    }

    #[test]
    fn file_stat_serializes_camel_case() {
        // The frontend backfill ledger expects EXACTLY { "mtimeMs", "size" }.
        let stat = FileStat {
            mtime_ms: 1234,
            size: 42,
        };
        let json = serde_json::to_value(&stat).unwrap();
        assert_eq!(json, serde_json::json!({ "mtimeMs": 1234, "size": 42 }));
    }

    #[test]
    fn drag_cleanup_uses_staging_time_for_cloud_copies_and_hard_links() {
        use std::time::{Duration, UNIX_EPOCH};
        let time = UNIX_EPOCH + Duration::from_millis(1_798_573_000_000);
        assert_eq!(drag_materialization_time("syncshot-cloud-1798573000000-image.png"), Some(time));
        assert_eq!(drag_materialization_time("syncshot-drag-1798573000000000000.png"), Some(time));
        assert_eq!(drag_materialization_time("syncshot-cloud-uuid-image.png"), None);
        assert_eq!(drag_materialization_time("shot_1798573000000.png"), None);
    }

    #[test]
    fn safe_synced_filename_keeps_valid_names() {
        assert_eq!(safe_synced_filename("abc123.png").unwrap(), "abc123.png");
        assert_eq!(
            safe_synced_filename("doc-id_42.png").unwrap(),
            "doc-id_42.png"
        );
    }

    #[test]
    fn safe_synced_filename_sanitizes_path_and_space_chars() {
        // A Firestore doc id is alphanumeric, but defend against anything that
        // could escape the cache dir or break the write. Dots are allowed, but
        // every path separator becomes '_' so the result can't escape the dir.
        assert_eq!(
            safe_synced_filename("../etc/passwd").unwrap(),
            ".._etc_passwd"
        );
        assert!(!safe_synced_filename("../etc/passwd").unwrap().contains('/'));
        assert_eq!(safe_synced_filename("a b/c.png").unwrap(), "a_b_c.png");
    }

    #[test]
    fn safe_synced_filename_falls_back_when_empty() {
        // Only a truly empty name triggers the generated fallback.
        let generated = safe_synced_filename("").unwrap();
        assert!(generated.starts_with("synced_"), "got: {generated}");
        assert!(generated.ends_with(".png"), "got: {generated}");
    }

    #[test]
    fn synced_filename_uses_real_type_over_requested_extension() {
        // Receive path always asks for `{docId}.png`; JPEG bytes must override
        // the extension so the saved file gets a Finder preview.
        let jpeg = [0xFF, 0xD8, 0xFF, 0xE0];
        assert_eq!(
            synced_filename_for("doc123.png", &jpeg).unwrap(),
            "doc123.jpg"
        );

        let png = b"\x89PNG\r\n\x1a\n";
        assert_eq!(
            synced_filename_for("doc123.png", png).unwrap(),
            "doc123.png"
        );

        let webp = b"RIFF\x24\x00\x00\x00WEBPVP8 ";
        assert_eq!(
            synced_filename_for("doc123.png", webp).unwrap(),
            "doc123.webp"
        );
    }

    #[test]
    fn synced_filename_keeps_name_when_type_unknown() {
        // Unrecognized bytes leave the (sanitized) requested name untouched.
        assert_eq!(
            synced_filename_for("doc123.png", b"not an image").unwrap(),
            "doc123.png"
        );
    }

    #[test]
    fn download_write_preserves_existing_file_and_real_type() {
        let dir = std::env::temp_dir().join(format!(
            "syncshot-download-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
        ));
        let png = b"\x89PNG\r\n\x1a\n";

        let first = write_image_to_directory(&dir, "shot.jpg", png).unwrap();
        let second = write_image_to_directory(&dir, "shot.jpg", png).unwrap();

        assert_eq!(first.file_name().unwrap(), "shot.png");
        assert_eq!(second.file_name().unwrap(), "shot (1).png");
        assert_eq!(fs::read(first).unwrap(), png);
        assert_eq!(fs::read(second).unwrap(), png);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn scan_screenshot_paths_orders_real_extensions_newest_first() {
        let dir = std::env::temp_dir().join(format!(
            "syncshot-list-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("older.jpg"), b"jpg").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(dir.join("newer.heic"), b"heic").unwrap();
        fs::write(dir.join("ignore.txt"), b"text").unwrap();

        let names: Vec<String> = scan_screenshot_paths(&dir)
            .unwrap()
            .into_iter()
            .map(|entry| {
                entry
                    .path
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .into_owned()
            })
            .collect();

        assert_eq!(names, vec!["newer.heic", "older.jpg"]);
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn merged_sources_page_newest_files_before_older_ones() {
        let root = std::env::temp_dir().join(format!(
            "syncshot-multi-source-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos(),
        ));
        let cache = root.join("cache");
        let desktop = root.join("desktop");
        fs::create_dir_all(&cache).unwrap();
        fs::create_dir_all(&desktop).unwrap();
        fs::write(cache.join("older.png"), b"png").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(20));
        fs::write(desktop.join("newer.jpg"), b"jpg").unwrap();

        let names: Vec<String> = indexed_screenshot_paths_from_dirs(vec![
            cache.to_string_lossy().into_owned(),
            desktop.to_string_lossy().into_owned(),
        ])
        .unwrap()
        .into_iter()
        .map(|path| path.file_name().unwrap().to_string_lossy().into_owned())
        .collect();

        assert_eq!(names, vec!["newer.jpg", "older.png"]);
        fs::remove_dir_all(root).unwrap();
    }
}

/// Write text to the system clipboard (re-copy a synced ClipboardX entry).
#[tauri::command]
pub async fn set_clipboard_text(text: String) -> Result<(), String> {
    crate::clipboard::set_clipboard_string(&text)
}

/// Copy an existing image file to the system clipboard.
/// Used when a screenshot arrives via folder sync from another Mac.
#[tauri::command]
pub async fn copy_to_clipboard(path: String) -> Result<(), String> {
    // Multi-MB fs::read + NSPasteboard write; auto-fires on every fresh
    // arrival, so it must never run inline on a runtime worker. NSPasteboard
    // off-main matches the existing clipboard watcher thread.
    tauri::async_runtime::spawn_blocking(move || copy_image_to_clipboard(&path))
        .await
        .map_err(|e| format!("Clipboard task failed: {}", e))?
}

/// Delete a file (used to remove the temp capture once saved)
#[tauri::command]
pub async fn delete_file(path: String) -> Result<(), String> {
    if std::path::Path::new(&path).exists() {
        crate::image::delete_thumbnail_cache_for_source(&path);
        fs::remove_file(&path).map_err(|e| format!("Failed to delete file: {}", e))?;
    }
    Ok(())
}

/// Preferences is created on demand and destroyed by its own close button.
#[tauri::command]
pub(crate) async fn open_preferences_window(app: tauri::AppHandle) -> tauri::Result<()> {
    use tauri::{window::Color, Manager, WebviewUrl, WebviewWindowBuilder};

    static OPENING: tauri::async_runtime::Mutex<()> = tauri::async_runtime::Mutex::const_new(());
    let _opening = OPENING.lock().await;
    let window = match app.get_webview_window("preferences") {
        Some(window) => window,
        None => {
            #[cfg(debug_assertions)]
            let url = WebviewUrl::App("?preferences".into());
            #[cfg(not(debug_assertions))]
            let url = WebviewUrl::External(
                format!("http://localhost:{}/?preferences", crate::LOCALHOST_PORT)
                    .parse()
                    .expect("valid bundled Preferences URL"),
            );

            let builder = WebviewWindowBuilder::new(&app, "preferences", url)
                .title("SyncShot Preferences")
                .inner_size(560.0, 740.0)
                .min_inner_size(400.0, 480.0)
                .center()
                .visible(false)
                .accept_first_mouse(true)
                .background_color(Color(0, 0, 0, 255));
            #[cfg(target_os = "macos")]
            let builder = builder
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true);
            builder.build()?
        }
    };

    // Reopen the launcher if the user hid it from the menu bar.
    if let Some(rail) = app.get_webview_window("main") {
        if !rail.is_visible()? {
            rail.show()?;
        }
    }
    window.unminimize()?;
    window.show()?;
    window.set_focus()
}

/// Build the editor on first use and reuse it between editing sessions. The label
/// must keep the "editor-" prefix because capability files scope IPC to
/// "editor-*".
pub const EDITOR_WINDOW_LABEL: &str = "editor-main";

/// Image path waiting for the editor webview. Events emitted while the
/// webview is still booting are silently dropped, so opens park the path
/// here and the editor pulls it on mount AND on every "editor-open" ping
/// (take semantics — each request is consumed exactly once).
#[derive(Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EditorPendingSource {
    image_path: String,
    image_url: Option<String>,
    preview_url: Option<String>,
    request_id: Option<String>,
    owner_uid: Option<String>,
    read_only: bool,
    anchor: Option<[f64; 2]>,
}

static EDITOR_PENDING_PATH: Mutex<Option<EditorPendingSource>> = Mutex::new(None);

#[tauri::command]
pub fn take_editor_pending_path() -> Option<EditorPendingSource> {
    EDITOR_PENDING_PATH.lock().ok().and_then(|mut g| g.take())
}

/// Build the singleton editor webview. The URL carries a sentinel instead of
/// a real path — the image is always delivered through the pending-path slot
/// so first open and reuse share one code path.
fn build_editor_window(app: &tauri::AppHandle) -> Result<tauri::WebviewWindow, String> {
    use tauri::{TitleBarStyle, WebviewUrl, WebviewWindowBuilder};
    WebviewWindowBuilder::new(
        app,
        EDITOR_WINDOW_LABEL,
        WebviewUrl::App("?editor=__pending__".into()),
    )
    .inner_size(900.0, 700.0)
    .min_inner_size(260.0, 220.0)
    .decorations(true)
    .title_bar_style(TitleBarStyle::Overlay)
    .hidden_title(true)
    .title("")
    .resizable(true)
    .center()
    .visible(false)
    .focused(false)
    .accept_first_mouse(true)
    .build()
    .map_err(|e| format!("Failed to open editor window: {}", e))
}

/// Position the editor on the display where its thumbnail was selected.
#[tauri::command]
pub async fn center_editor_window(
    window: tauri::WebviewWindow,
    anchor: Option<[f64; 2]>,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<(), String> {
    if window.label() != EDITOR_WINDOW_LABEL {
        return Err("Expected screenshot editor".into());
    }
    #[cfg(target_os = "macos")]
    {
        let (tx, mut rx) = tauri::async_runtime::channel(1);
        window
            .with_webview(move |view| {
                extern "C" {
                    fn syncshot_center_editor(
                        view: *mut std::ffi::c_void,
                        w: f64,
                        h: f64,
                        x: f64,
                        y: f64,
                    );
                }
                let [x, y] = anchor.unwrap_or([f64::NAN; 2]);
                unsafe {
                    syncshot_center_editor(
                        view.inner().cast(),
                        width.unwrap_or(0.0),
                        height.unwrap_or(0.0),
                        x,
                        y,
                    )
                };
                let _ = tx.try_send(());
            })
            .map_err(|e| e.to_string())?;
        rx.recv()
            .await
            .ok_or_else(|| "Editor window unavailable".to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = anchor;
        if let (Some(w), Some(h)) = (width, height) {
            window
                .set_size(tauri::LogicalSize::new(w, h))
                .map_err(|e| e.to_string())?;
        }
        window.center().map_err(|e| e.to_string())
    }
}

/// Wake the singleton before pinging it. A hidden WKWebView can suspend both
/// the pending-open listener and the image decoder it needs in order to show.
#[tauri::command]
pub async fn open_editor_window(
    app: tauri::AppHandle,
    label: String,
    image_path: String,
    image_url: Option<String>,
    preview_url: Option<String>,
    request_id: Option<String>,
    owner_uid: Option<String>,
    read_only: Option<bool>,
    anchor: Option<[f64; 2]>,
) -> Result<(), String> {
    use tauri::{Emitter, Manager};
    let _ = label; // singleton now; parameter kept for IPC compatibility
    if !image_path.is_empty() {
        if let Ok(mut pending) = EDITOR_PENDING_PATH.lock() {
            *pending = Some(EditorPendingSource {
                image_path,
                owner_uid,
                read_only: read_only.unwrap_or(false),
                anchor,
                image_url: image_url.filter(|url| !url.is_empty()),
                preview_url: preview_url.filter(|url| !url.is_empty()),
                request_id,
            });
        }
    }
    let win = match app.get_webview_window(EDITOR_WINDOW_LABEL) {
        Some(win) => win,
        None => build_editor_window(&app)?,
    };
    let _ = win.unminimize();
    center_editor_window(win.clone(), anchor, None, None).await?;
    win.show().map_err(|e| e.to_string())?;
    win.set_focus().map_err(|e| e.to_string())?;
    win.emit("editor-open", ()).map_err(|e| e.to_string())
}

/// Copy an editor export independently of its temporary file lifetime.
#[tauri::command]
pub async fn copy_png_bytes_to_clipboard(request: tauri::ipc::Request<'_>) -> Result<(), String> {
    let bytes = match request.body() {
        tauri::ipc::InvokeBody::Raw(bytes) => bytes.clone(),
        _ => return Err("copy_png_bytes_to_clipboard expects a raw byte body".to_string()),
    };
    tauri::async_runtime::spawn_blocking(move || copy_image_bytes_to_clipboard(&bytes))
        .await
        .map_err(|error| format!("Clipboard task failed: {}", error))?
}

/// Save an edited image from base64 data
#[tauri::command]
pub async fn save_edited_image(
    image_data: String,
    save_dir: String,
    copy_to_clip: bool,
    overwrite_path: Option<String>,
) -> Result<String, String> {
    // Base64 decode of a multi-MB export + file write + pasteboard: blocking.
    tauri::async_runtime::spawn_blocking(move || {
        let saved_path = match overwrite_path {
            Some(ref p) if !p.is_empty() => save_base64_image_to_path(&image_data, p)?,
            _ => save_base64_image(&image_data, &save_dir, "syncshot")?,
        };

        if copy_to_clip {
            copy_image_to_clipboard(&saved_path)?;
        }

        Ok(saved_path)
    })
    .await
    .map_err(|e| format!("Save task failed: {}", e))?
}

/// Save an edited image from RAW PNG bytes (the `tauri::ipc::Request` body).
/// Faster sibling of `save_edited_image`: skips the base64 data-URL round-trip
/// (~33% larger payload plus a multi-MB JSON string parse) — the webview ships
/// the ArrayBuffer straight through the IPC raw-body path. Invoke with the
/// bytes as the request body and the options as headers:
///
///   invoke('save_edited_image_bytes', new Uint8Array(bytes), { headers: {
///     'save-dir': encodeURIComponent(saveDir),     // required unless overwrite-path set
///     'copy-to-clip': '1',                         // optional: '1' or 'true'
///     'overwrite-path': encodeURIComponent(path),  // optional: exact path to overwrite
///   }})
///
/// Header values are percent-encoded so non-ASCII paths survive HTTP header
/// transport. `save_edited_image` (data-URL string) keeps working unchanged.
#[tauri::command]
pub async fn save_edited_image_bytes(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let bytes: Vec<u8> = match request.body() {
        tauri::ipc::InvokeBody::Raw(b) => b.clone(),
        _ => return Err("save_edited_image_bytes expects a raw byte body".to_string()),
    };
    let header = |name: &str| -> Result<Option<String>, String> {
        match request.headers().get(name) {
            None => Ok(None),
            Some(v) => {
                let s = v
                    .to_str()
                    .map_err(|e| format!("invalid {} header: {}", name, e))?;
                let decoded = urlencoding::decode(s)
                    .map_err(|e| format!("invalid {} header: {}", name, e))?;
                Ok(Some(decoded.into_owned()))
            }
        }
    };
    let save_dir = header("save-dir")?;
    let overwrite_path = header("overwrite-path")?.filter(|p| !p.is_empty());
    let copy_to_clip = matches!(header("copy-to-clip")?.as_deref(), Some("1") | Some("true"));

    tauri::async_runtime::spawn_blocking(move || {
        let saved_path = match overwrite_path {
            Some(ref p) => crate::image::save_image_bytes_to_path(&bytes, p)?,
            None => {
                let dir =
                    save_dir.ok_or("save-dir header required when overwrite-path is not set")?;
                crate::image::save_image_bytes(&bytes, &dir, "syncshot")?
            }
        };
        if copy_to_clip {
            copy_image_to_clipboard(&saved_path)?;
        }
        Ok(saved_path)
    })
    .await
    .map_err(|e| format!("Save task failed: {}", e))?
}

/// Return the legacy app-data screenshot path without creating it. Command name
/// is kept for migration/settings IPC compatibility.
#[tauri::command]
pub async fn get_desktop_directory() -> Result<String, String> {
    Ok(get_syncshot_dir_path())
}

/// Durable staging for captures whose original has not reached Firebase.
#[tauri::command]
pub async fn get_capture_outbox(app: AppHandle, account_hash: String) -> Result<String, String> {
    use tauri::Manager;
    if account_hash.len() != 64 || !account_hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err("Invalid capture account".into());
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|error| error.to_string())?
        .join("CaptureOutbox")
        .join(account_hash);
    let mut builder = fs::DirBuilder::new();
    builder.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder
        .create(&dir)
        .map_err(|error| format!("Could not create capture outbox: {error}"))?;
    Ok(dir.to_string_lossy().into_owned())
}

/// Remove the legacy screenshot directory after its images have migrated.
/// Refuses to remove a non-empty directory (apart from Finder's `.DS_Store`),
/// so an upload failure can never erase the only remaining copy.
#[tauri::command]
pub async fn remove_legacy_screenshot_directory() -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(|| {
        let dir = PathBuf::from(get_syncshot_dir_path());
        if !dir.exists() {
            return Ok(());
        }
        let finder_metadata = dir.join(".DS_Store");
        if finder_metadata.is_file() {
            fs::remove_file(&finder_metadata)
                .map_err(|e| format!("Failed to remove legacy Finder metadata: {e}"))?;
        }
        fs::remove_dir(&dir)
            .map_err(|e| format!("Legacy screenshot directory is not empty; preserving it: {e}"))
    })
    .await
    .map_err(|e| format!("Legacy cache cleanup task failed: {e}"))?
}

/// Get the raw user Desktop path (no subfolder). Used to detect legacy save dirs.
#[tauri::command]
pub async fn get_desktop_root() -> Result<String, String> {
    get_desktop_path()
}

/// List a newest-first page of screenshot files in a directory.
///
/// The frontend requests a small initial page for the edge rail, then asks for
/// older pages while the user scrolls. Keeping the IPC response bounded prevents
/// a large local cache from being copied into the webview on every poll.
#[tauri::command]
pub async fn list_screenshots(
    dir: String,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<Vec<String>, String> {
    // Directory scans and metadata I/O remain off the async runtime. An
    // unchanged directory takes the cached index path (one directory stat),
    // while capture/download/delete invalidates it through directory mtime.
    tauri::async_runtime::spawn_blocking(move || {
        let path = std::path::Path::new(&dir);
        if !path.exists() {
            return Ok(Vec::new());
        }
        let files = indexed_screenshot_paths(path)?;
        let offset = offset.unwrap_or(0);
        let limit = limit.unwrap_or(usize::MAX);
        Ok(files
            .into_iter()
            .skip(offset)
            .take(limit)
            .map(|entry| entry.path.to_string_lossy().into_owned())
            .collect())
    })
    .await
    .map_err(|e| format!("List task failed: {}", e))?
}

/// List a newest-first page across several screenshot directories. Existing
/// Desktop screenshots remain available after SyncShot moves new captures to
/// its private cache; this only reads directory metadata and never copies,
/// uploads, or decodes an image.
#[tauri::command]
pub async fn list_screenshots_from_dirs(
    dirs: Vec<String>,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let offset = offset.unwrap_or(0);
        let limit = limit.unwrap_or(usize::MAX);
        Ok::<Vec<String>, String>(
            indexed_screenshot_paths_from_dirs(dirs)?
                .into_iter()
                .skip(offset)
                .take(limit)
                .map(|path| path.to_string_lossy().into_owned())
                .collect(),
        )
    })
    .await
    .map_err(|e| format!("List task failed: {}", e))?
}

/// List the local screenshot sources for the active SyncShot write directory.
/// Source selection happens natively, so it is reliable before React settings
/// and Firebase auth have hydrated.
#[tauri::command]
pub async fn list_screenshot_sources(
    dir: String,
    offset: Option<usize>,
    limit: Option<usize>,
) -> Result<Vec<String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let offset = offset.unwrap_or(0);
        let limit = limit.unwrap_or(usize::MAX);
        Ok::<Vec<String>, String>(
            indexed_screenshot_paths_from_dirs(screenshot_source_dirs(dir)?)?
                .into_iter()
                .skip(offset)
                .take(limit)
                .map(|path| path.to_string_lossy().into_owned())
                .collect(),
        )
    })
    .await
    .map_err(|e| format!("List task failed: {}", e))?
}

/// Get the system temp directory path (cross-platform)
/// Returns the canonical/resolved path to avoid symlink issues
#[tauri::command]
pub async fn get_temp_directory() -> Result<String, String> {
    let temp_dir = std::env::temp_dir();
    // Canonicalize to resolve symlinks (e.g., /tmp -> /private/tmp on macOS)
    let canonical = temp_dir.canonicalize().unwrap_or(temp_dir);
    canonical
        .to_str()
        .map(|s| s.to_string())
        .ok_or_else(|| "Failed to convert temp directory path to string".to_string())
}

/// Return a cached, downscaled thumbnail of the screenshot at `path` as raw PNG
/// BYTES (via `tauri::ipc::Response`, so the frontend receives an ArrayBuffer —
/// not a JSON number array). Decode/resize/encode runs on a blocking thread so
/// fast scrolling (many concurrent calls) never stalls the async runtime.
///
/// Returns BYTES, not a file path, on purpose: the release webview's
/// `http://localhost:38217` origin cannot CORS-load an `asset://` path, so the
/// frontend builds a same-origin `blob:` URL from these bytes (works in dev AND
/// release). The on-disk thumbnail cache is still reused under the hood.
#[tauri::command]
pub async fn get_screenshot_thumbnail(
    path: String,
    max_px: u32,
) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        crate::image::screenshot_thumbnail_bytes(&path, max_px)
    })
    .await
    .map_err(|e| format!("Thumbnail task failed: {}", e))??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Return the on-disk PATH of the cached thumbnail for `path` (generating it
/// if missing — same cache and pipeline as `get_screenshot_thumbnail`). The
/// frontend hands this path to the OS as a native drag icon: the drag plugin
/// reads the file directly, so no bytes cross IPC. The bytes contract of
/// `get_screenshot_thumbnail` is unchanged.
#[tauri::command]
pub async fn get_screenshot_thumbnail_path(path: String, max_px: u32) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || crate::image::screenshot_thumbnail(&path, max_px))
        .await
        .map_err(|e| format!("Thumbnail task failed: {}", e))?
}

/// Return a LOCAL file's raw, FULL-RES bytes as `tauri::ipc::Response` (the
/// frontend receives an ArrayBuffer, not a JSON number array).
///
/// Why this exists: the release webview's `http://localhost:38217` origin
/// CANNOT CORS-load an `asset://` path, so the sync layer's old
/// `fetch(convertFileSrc(path))` REJECTS for local cache files in release —
/// breaking own-capture upload, the share-link button, and local-file probing.
/// Reading the bytes in Rust and handing them back over IPC is origin-
/// independent: it works in `tauri dev` AND the release localhost build. The
/// frontend wraps these bytes in a `Blob` and hashes/uploads exactly as before.
#[tauri::command]
pub async fn read_image_bytes(path: String) -> Result<tauri::ipc::Response, String> {
    let bytes = tauri::async_runtime::spawn_blocking(move || {
        std::fs::read(&path).map_err(|e| format!("Failed to read {}: {}", path, e))
    })
    .await
    .map_err(|e| format!("Read task failed: {}", e))??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Read a dropped image without changing the original on disk.
#[tauri::command]
pub async fn read_dropped_image(path: String) -> Result<tauri::ipc::Response, String> {
    use crate::image::{detect_image_kind, screenshot_thumbnail_bytes, ImageKind};
    use std::io::Read;

    let bytes = tauri::async_runtime::spawn_blocking(move || {
        const LIMIT: u64 = 25 * 1024 * 1024;
        let metadata = fs::metadata(&path).map_err(|_| "Could not open dropped image")?;
        if !metadata.is_file() {
            return Err("Drop an image file".to_string());
        }
        if metadata.len() > LIMIT {
            return Err("Image must be 25 MB or smaller".to_string());
        }
        let mut bytes = Vec::new();
        fs::File::open(&path)
            .and_then(|file| file.take(LIMIT + 1).read_to_end(&mut bytes))
            .map_err(|_| "Could not read dropped image")?;
        if bytes.len() as u64 > LIMIT {
            return Err("Image must be 25 MB or smaller".to_string());
        }
        match detect_image_kind(&bytes) {
            Some(ImageKind::Png | ImageKind::Jpeg | ImageKind::Gif | ImageKind::Webp) => Ok(bytes),
            kind => {
                let extension = Path::new(&path)
                    .extension()
                    .and_then(|ext| ext.to_str())
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                if kind != Some(ImageKind::Heic)
                    && !matches!(
                        extension.as_str(),
                        "avif" | "heic" | "heif" | "tif" | "tiff" | "bmp"
                    )
                {
                    return Err(
                        "Drop a PNG, JPEG, GIF, WebP, HEIC, AVIF, TIFF, or BMP image".to_string(),
                    );
                }
                let normalized = screenshot_thumbnail_bytes(&path, 6144)
                    .map_err(|_| "Could not decode dropped image")?;
                if normalized.len() as u64 > LIMIT {
                    return Err("Image must be 25 MB or smaller after conversion".to_string());
                }
                Ok(normalized)
            }
        }
    })
    .await
    .map_err(|_| "Could not read dropped image")??;
    Ok(tauri::ipc::Response::new(bytes))
}

/// Return Firebase image bytes directly to the editor webview. The response is
/// raw IPC bytes, never a local screenshot file.
#[tauri::command]
pub async fn read_remote_image_bytes(url: String) -> Result<tauri::ipc::Response, String> {
    let bytes = fetch_synced_image_bytes(&url).await?;
    Ok(tauri::ipc::Response::new(bytes.to_vec()))
}

/// Cheap existence probe for a LOCAL file path. Used by the sync layer to ask
/// "is the local cache file still present?" without a CORS `asset://` fetch
/// (which always fails from the release localhost origin) and without reading
/// the whole file's bytes. Returns false on a missing file or any stat error.
/// Async so the stat runs on a runtime worker, not the main thread (a sync
/// command body executes on main — one slow/network volume stat = UI hitch).
#[tauri::command]
pub async fn file_exists(path: String) -> bool {
    std::path::Path::new(&path).is_file()
}

/// File metadata for the sync backfill ledger: mtime (ms since epoch) + size.
/// Serializes as `{ "mtimeMs": <number>, "size": <number> }` — the exact shape
/// the frontend `FileStat` interface (src/lib/sync/backfillLedger.ts) expects.
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileStat {
    pub mtime_ms: u64,
    pub size: u64,
}

/// Stat a LOCAL file (mtime + size) for the sync layer's backfill ledger,
/// without reading any bytes and without a CORS `asset://` fetch (impossible
/// from the release localhost origin). Like `file_exists`, but returns real
/// metadata; the stat runs on a blocking thread so a slow/network volume never
/// stalls the async runtime.
#[tauri::command]
pub async fn stat_file(path: String) -> Result<FileStat, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let meta =
            std::fs::metadata(&path).map_err(|e| format!("Failed to stat {}: {}", path, e))?;
        let mtime_ms = meta
            .modified()
            .map_err(|e| format!("Failed to read mtime of {}: {}", path, e))?
            .duration_since(std::time::UNIX_EPOCH)
            .map_err(|e| format!("mtime of {} predates epoch: {}", path, e))?
            .as_millis() as u64;
        Ok(FileStat {
            mtime_ms,
            size: meta.len(),
        })
    })
    .await
    .map_err(|e| format!("Stat task failed: {}", e))?
}

/// Permission is revocable while this process is alive. Never cache a grant:
/// removing SyncShot from Screen Recording must cause the next capture to ask
/// macOS again, without requiring the user to quit the app first.
fn ensure_screen_recording_permission(
    preflight: impl FnOnce() -> bool,
    request: impl FnOnce() -> bool,
) -> Result<(), String> {
    if preflight() || request() {
        Ok(())
    } else {
        Err("Screen Recording permission not granted".to_string())
    }
}

#[cfg(target_os = "macos")]
fn screen_recording_allowed() -> bool {
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
    }
    unsafe { CGPreflightScreenCaptureAccess() }
}

#[cfg(not(target_os = "macos"))]
fn screen_recording_allowed() -> bool {
    true
}

#[cfg(target_os = "macos")]
fn request_screen_recording_permission() -> bool {
    let granted = request_screen_recording_permission_in_fresh_process();
    HELPER_CONFIRMED_ACCESS.store(granted, Ordering::SeqCst);
    granted
}

#[cfg(target_os = "macos")]
fn request_screen_recording_permission_in_fresh_process() -> bool {
    match crate::capture_permission::request() {
        Ok(granted) => {
            capture_diagnostic(if granted {
                "fresh-permission-granted"
            } else {
                "fresh-permission-not-granted"
            });
            granted
        }
        Err(error) => {
            capture_diagnostic("fresh-permission-helper-error");
            eprintln!("{error}");
            false
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn request_screen_recording_permission() -> bool {
    true
}

fn check_and_activate_permission() -> Result<(), String> {
    ensure_screen_recording_permission(
        screen_recording_allowed,
        request_screen_recording_permission,
    )
}

/// CGPreflightScreenCaptureAccess is cached per process: a SyncShot process
/// that launched before access was granted (or whose ad-hoc signature changed)
/// keeps reporting false even though a fresh process sees the grant. Each
/// fresh-process check launches the full app binary, and that used to happen
/// twice, serially, before every capture UI appeared (the shortcut lag).
/// Once a fresh process has confirmed access, later captures start the picker
/// immediately and repeat the check alongside it, so revoking access is still
/// detected on every capture.
static HELPER_CONFIRMED_ACCESS: AtomicBool = AtomicBool::new(false);

#[derive(Debug, PartialEq, Eq)]
enum PermissionPlan {
    /// This process can see the grant directly.
    Granted,
    /// Start capture now; confirm access in a fresh process meanwhile.
    VerifyAlongside,
    /// Nothing has confirmed access yet: ask before showing capture UI.
    RequestFirst,
}

fn permission_plan(preflight: bool, helper_confirmed: bool) -> PermissionPlan {
    if preflight {
        PermissionPlan::Granted
    } else if helper_confirmed {
        PermissionPlan::VerifyAlongside
    } else {
        PermissionPlan::RequestFirst
    }
}

fn current_permission_plan() -> PermissionPlan {
    permission_plan(
        screen_recording_allowed(),
        HELPER_CONFIRMED_ACCESS.load(Ordering::SeqCst),
    )
}

/// A fresh-process confirmation still running while capture UI is on screen.
struct PermissionCheck(Option<std::thread::JoinHandle<bool>>);

impl PermissionCheck {
    fn start() -> Result<Self, String> {
        match current_permission_plan() {
            PermissionPlan::Granted => Ok(Self(None)),
            PermissionPlan::VerifyAlongside => {
                capture_diagnostic("permission-verify-alongside");
                Ok(Self(Some(std::thread::spawn(
                    request_screen_recording_permission,
                ))))
            }
            PermissionPlan::RequestFirst => check_and_activate_permission()
                .map(|()| Self(None))
                .map_err(|e| {
                    format!("Permission check failed: {}. Please ensure Screen Recording permission is granted in System Settings > Privacy & Security > Screen Recording.", e)
                }),
        }
    }

    /// Wait for the confirmation. On denial the capture is stopped and its
    /// file discarded, exactly as if the check had failed before it started.
    fn finish(self, child: &mut std::process::Child, path: &Path) -> Result<(), String> {
        let Some(handle) = self.0 else {
            return Ok(());
        };
        if handle.join().unwrap_or(false) {
            return Ok(());
        }
        let _ = child.kill();
        let _ = child.wait();
        let _ = std::fs::remove_file(path);
        Err("Screen Recording permission required. Enable SyncShot in System Settings > Privacy & Security > Screen Recording, then try capturing again. If macOS asks you to quit and reopen, follow that prompt.".to_string())
    }
}

/// Ask from the main thread while the application is active, before the
/// frontend hides its window or waits for cloud access. False is a normal
/// outcome: macOS is free to suppress a previously denied consent dialog.
#[tauri::command]
pub async fn request_capture_permission(app: AppHandle) -> Result<bool, String> {
    capture_diagnostic("permission-check");
    tauri::async_runtime::spawn_blocking(move || {
        match current_permission_plan() {
            PermissionPlan::Granted => {
                capture_diagnostic("permission-granted");
                crate::capture_permission::recover_if_needed(true)?;
                return Ok(true);
            }
            // The capture command re-confirms in a fresh process while its
            // picker is already visible; do not hold the shortcut for it here.
            PermissionPlan::VerifyAlongside => return Ok(true),
            PermissionPlan::RequestFirst => {}
        }
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        app.run_on_main_thread(move || {
            #[cfg(target_os = "macos")]
            unsafe {
                use objc2::{
                    msg_send,
                    runtime::{AnyClass, AnyObject},
                };
                if let Some(cls) = AnyClass::get("NSApplication") {
                    let ns_app: *mut AnyObject = msg_send![cls, sharedApplication];
                    if !ns_app.is_null() {
                        let _: () = msg_send![ns_app, activateIgnoringOtherApps: true];
                    }
                }
            }
            let _ = tx.send(());
        })
        .map_err(|e| format!("Permission request failed: {e}"))?;
        rx.recv()
            .map_err(|e| format!("Permission request failed: {e}"))?;
        // Fresh process requests on its own main thread. Do not block the
        // application's main loop while the OS consent dialog is pending.
        let granted = crate::capture_permission::request()?;
        HELPER_CONFIRMED_ACCESS.store(granted, Ordering::SeqCst);
        capture_diagnostic(if granted {
            "fresh-permission-granted"
        } else {
            "fresh-permission-not-granted"
        });
        crate::capture_permission::recover_if_needed(granted)?;
        Ok(granted)
    })
    .await
    .map_err(|e| format!("Permission task failed: {e}"))?
}

/// Place and size the rail together so the notch launcher stays fixed during expansion.
#[tauri::command]
pub fn show_image_copied(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        if window.label() != "main" {
            return Err("Expected the SyncShot launcher".into());
        }
        extern "C" {
            fn syncshot_show_image_copied(view: *mut std::ffi::c_void);
        }
        window
            .with_webview(move |view| unsafe { syncshot_show_image_copied(view.inner().cast()) })
            .map_err(|error| error.to_string())?;
    }
    #[cfg(not(target_os = "macos"))]
    let _ = window;
    Ok(())
}

#[tauri::command]
pub async fn set_rail_frame(
    window: tauri::WebviewWindow,
    width: f64,
    height: f64,
    reveal: Option<bool>,
    instant: Option<bool>,
) -> Result<(), String> {
    if window.label() != "main" || ![width, height].iter().all(|n| n.is_finite() && *n > 0.0) {
        return Err("Invalid rail frame".into());
    }
    #[cfg(target_os = "macos")]
    {
        extern "C" {
            fn syncshot_place_rail(
                view: *mut std::ffi::c_void,
                width: f64,
                height: f64,
                reveal: bool,
                instant: bool,
            ) -> bool;
        }

        let (tx, mut rx) = tauri::async_runtime::channel(1);
        window
            .with_webview(move |webview| {
                let frame_applied = unsafe {
                    syncshot_place_rail(
                        webview.inner().cast(),
                        width,
                        height,
                        reveal.unwrap_or(false),
                        instant.unwrap_or(false),
                    )
                };
                let _ = tx.try_send(frame_applied);
            })
            .map_err(|e| e.to_string())?;
        if rx.recv().await != Some(true) {
            return Err("Rail window unavailable".into());
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = instant;
        window
            .set_size(tauri::LogicalSize::new(width, height))
            .map_err(|e| e.to_string())?;
        window.center().map_err(|e| e.to_string())?;
        if reveal.unwrap_or(false) && !window.is_visible().map_err(|e| e.to_string())? {
            window.show().map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// Rail drag lifecycle stages from the webview, logged beside capture stages.
/// Only short fixed-vocabulary tokens are accepted, never paths or content.
#[tauri::command]
pub fn drag_diagnostic(stage: String) {
    let valid = !stage.is_empty()
        && stage.len() <= 80
        && stage
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | ' ' | '=' | '.'));
    if valid {
        capture_diagnostic(&format!("drag {stage}"));
    }
}

/// Bounded, local diagnostics contain only capture stages, never keys, account
/// details, image paths, or image content. Useful when OS consent fails silently.
pub(crate) fn capture_diagnostic(stage: &str) {
    use std::sync::mpsc::{sync_channel, SyncSender};

    static LOG: OnceLock<SyncSender<(u128, String)>> = OnceLock::new();
    let time = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis();
    let sender = LOG.get_or_init(|| {
        let (sender, receiver) = sync_channel::<(u128, String)>(128);
        std::thread::spawn(move || {
            for (time, stage) in receiver {
                write_capture_diagnostic(time, &stage);
            }
        });
        sender
    });
    // Keyboard and UI event handlers never wait for disk or a busy logger.
    let _ = sender.try_send((time, stage.to_owned()));
}

fn write_capture_diagnostic(time: u128, stage: &str) {
    let Some(root) = dirs::cache_dir() else {
        return;
    };
    let dir = root.join("com.aakashnarukula.syncshot");
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join("capture-diagnostics.log");
    let rotate = fs::metadata(&path)
        .map(|m| m.len() > 32_768)
        .unwrap_or(false);
    let mut options = fs::OpenOptions::new();
    options
        .create(true)
        .write(true)
        .append(!rotate)
        .truncate(rotate);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    if let Ok(mut file) = options.open(path) {
        let _ = writeln!(
            file,
            "{}.{:03} pid={} {stage}",
            time / 1000,
            time % 1000,
            std::process::id()
        );
    }
}

/// Access can also be revoked after preflight, while a region/window picker is
/// open. Recheck failures (including a missing output file) before calling them
/// cancellations, and request access even if the OS preflight result was stale.
fn capture_failure(
    stderr: &str,
    fallback: &str,
    preflight: impl FnOnce() -> bool,
    request: impl FnOnce() -> bool,
) -> String {
    let stderr = stderr.to_lowercase();
    let permission_error = stderr.contains("permission")
        || stderr.contains("denied")
        || stderr.contains("not authorized");
    if permission_error || !preflight() {
        request();
        "Screen Recording permission required. Enable SyncShot in System Settings > Privacy & Security > Screen Recording, then try capturing again. If macOS asks you to quit and reopen, follow that prompt.".to_string()
    } else {
        fallback.to_string()
    }
}

/// Blocking body shared by interactive region and window captures.
/// Runs on the blocking pool: the screencapture session lasts as long as the
/// user takes to drag a selection / pick a window (minutes, possibly), and the
/// old inline `wait_with_output()` parked a tokio worker for the whole session
/// — with workers = core count, a couple of captures plus other inline
/// blocking exhausted the runtime and EVERY async command queued for seconds.
fn native_capture_blocking(save_dir: &str, mode_flags: &[&str]) -> Result<String, String> {
    let permission = PermissionCheck::start()?;

    let filename = generate_filename("screenshot", "png")?;
    let screenshot_path = PathBuf::from(save_dir).join(&filename);
    let path_str = screenshot_path.to_string_lossy().to_string();

    let mut child = Command::new("screencapture")
        .args(mode_flags)
        .arg("-x")
        // `-o`: in window-capture mode, omit the window's drop shadow. macOS bakes
        // the shadow into a wide TRANSPARENT margin around the window, which the
        // editor renders as unwanted black padding. Safe to always pass — it only
        // affects window capture (no-op for interactive rectangle-region grabs).
        .arg("-o")
        .arg(&path_str)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to run screencapture: {}", e))?;
    capture_diagnostic("capture-picker-started");
    permission.finish(&mut child, &screenshot_path)?;

    let output = child
        .wait_with_output()
        .map_err(|e| format!("Failed to wait for screencapture: {}", e))?;

    if !output.status.success() {
        if screenshot_path.exists() {
            let _ = std::fs::remove_file(&screenshot_path);
        }
        return Err(capture_failure(
            &String::from_utf8_lossy(&output.stderr),
            "Screenshot was cancelled or failed",
            screen_recording_allowed,
            request_screen_recording_permission,
        ));
    }

    if screenshot_path.exists() {
        Ok(path_str)
    } else {
        Err(capture_failure(
            &String::from_utf8_lossy(&output.stderr),
            "Screenshot was cancelled or failed",
            screen_recording_allowed,
            request_screen_recording_permission,
        ))
    }
}

/// Minimal CoreGraphics FFI used to find which display the cursor is on so a
/// full-screen capture grabs THAT display (not always the main one) in a
/// multi-monitor setup. We link the frameworks directly to avoid pulling in the
/// `core-graphics` crate; objc2 already links these on macOS.
#[cfg(target_os = "macos")]
mod cg_cursor {
    use std::os::raw::c_void;

    pub type CGDirectDisplayID = u32;

    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct CGPoint {
        pub x: f64,
        pub y: f64,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct CGSize {
        pub width: f64,
        pub height: f64,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    pub struct CGRect {
        pub origin: CGPoint,
        pub size: CGSize,
    }

    type CGEventRef = *mut c_void;
    type CGEventSourceRef = *mut c_void;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        // Passing a NULL source yields an event carrying the CURRENT cursor
        // location — no accessibility permission required.
        fn CGEventCreate(source: CGEventSourceRef) -> CGEventRef;
        fn CGEventGetLocation(event: CGEventRef) -> CGPoint;
        // Finds the display(s) whose bounds contain `point`.
        fn CGGetDisplaysWithPoint(
            point: CGPoint,
            max_displays: u32,
            displays: *mut CGDirectDisplayID,
            matching_display_count: *mut u32,
        ) -> i32; // CGError; 0 == success
                  // Bounds in the GLOBAL display coordinate space: top-left origin,
                  // relative to the upper-left corner of the MAIN display, in points.
                  // This is exactly the space `screencapture -R<x,y,w,h>` expects.
        fn CGDisplayBounds(display: CGDirectDisplayID) -> CGRect;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
    }

    /// Returns the integer (x, y, width, height) rect — in the global,
    /// top-left-origin display coordinate space, in POINTS — of the display
    /// whose bounds contain `point`. `None` if no display contains the point.
    fn display_for_point(point: CGPoint) -> Option<(CGDirectDisplayID, (i64, i64, i64, i64))> {
        unsafe {
            let mut display: CGDirectDisplayID = 0;
            let mut count: u32 = 0;
            let err = CGGetDisplaysWithPoint(point, 1, &mut display, &mut count);
            if err != 0 || count == 0 {
                return None;
            }

            let bounds = CGDisplayBounds(display);
            let w = bounds.size.width.round() as i64;
            let h = bounds.size.height.round() as i64;
            if w <= 0 || h <= 0 {
                return None;
            }
            Some((
                display,
                (
                    bounds.origin.x.round() as i64,
                    bounds.origin.y.round() as i64,
                    w,
                    h,
                ),
            ))
        }
    }

    /// Get the display under the cursor and its global bounds in points.
    pub fn cursor_display() -> Option<(CGDirectDisplayID, (i64, i64, i64, i64))> {
        unsafe {
            let event = CGEventCreate(std::ptr::null_mut());
            if event.is_null() {
                return None;
            }
            let point = CGEventGetLocation(event);
            CFRelease(event as *const c_void);
            display_for_point(point)
        }
    }

    /// Returns the current cursor location in the GLOBAL, top-left-origin display
    /// coordinate space, in POINTS (logical) — exactly the space the JS hit-test
    /// expects (it compares against `availableMonitors` position/scaleFactor), so
    /// no Y flip or rescale is applied. `None` if the event can't be created.
    pub fn cursor_location() -> Option<(f64, f64)> {
        unsafe {
            let event = CGEventCreate(std::ptr::null_mut());
            if event.is_null() {
                return None;
            }
            let p = CGEventGetLocation(event);
            CFRelease(event as *const c_void);
            Some((p.x, p.y))
        }
    }
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CaptureMode {
    Region,
    Fullscreen,
    Window,
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturedScreenshot {
    path: String,
    preview_data_url: Option<String>,
}

struct CapturePreview {
    channel: Option<tauri::ipc::Channel<String>>,
    data_url: Option<String>,
}

/// Complete capture and restore the native window as one operation. A hidden
/// WKWebView can suspend JavaScript and hold the command response indefinitely.
#[tauri::command]
pub async fn capture_screenshot(
    window: tauri::WebviewWindow,
    save_dir: String,
    mode: CaptureMode,
    restore_size: Option<[f64; 2]>,
    on_preview: tauri::ipc::Channel<String>,
) -> Result<CapturedScreenshot, String> {
    if window.label() != "main" {
        return Err("Capture requires the main SyncShot window".into());
    }
    tauri::async_runtime::spawn_blocking(move || {
        let _lock = SCREENCAPTURE_LOCK
            .try_lock()
            .map_err(|_| "Screenshot already in progress".to_string())?;

        let mut preview = CapturePreview {
            channel: restore_size.map(|_| on_preview),
            data_url: None,
        };
        let result = match mode {
            CaptureMode::Fullscreen => {
                native_capture_fullscreen_blocking(&save_dir, &window, &mut preview)
            }
            // The window picker captures the selected window's own pixels.
            // Keep the notch visible while the user chooses a window.
            CaptureMode::Window => native_capture_window(&save_dir),
            CaptureMode::Region => {
                capture_window_number(&window, true).and_then(|number| {
                    // orderOut returns before WindowServer necessarily removed
                    // the notch. Keep errors on the common restore path too.
                    #[cfg(target_os = "macos")]
                    wait_for_window_to_hide(number)?;
                    #[cfg(not(target_os = "macos"))]
                    let _ = number;
                    native_capture_blocking(&save_dir, &["-i"])
                })
            }
        };

        // Region selection and the fullscreen CLI fallback hide the window. Wake WebKit at
        // its prior size in those cases. React expands once the new tile is
        // mounted. Never reopen a preview the user closed while PNG encoded.
        if !window.is_visible().unwrap_or(false) {
            let reveal = tauri::async_runtime::block_on(async {
                match restore_size {
                    Some([width, height]) => {
                        set_rail_frame(window.clone(), width, height, Some(true), None).await
                    }
                    None => window.show().map_err(|error| error.to_string()),
                }
            });
            if let Err(error) = &reveal {
                capture_diagnostic("capture-native-reveal-failed");
                eprintln!("Failed to restore SyncShot after capture: {error}");
                let _ = window.show();
            } else {
                capture_diagnostic("capture-native-revealed");
            }
        }
        result.map(|path| CapturedScreenshot {
            path,
            preview_data_url: preview.data_url,
        })
    })
    .await
    .map_err(|e| format!("Capture task failed: {e}"))?
}

fn capture_window_number(window: &tauri::WebviewWindow, hide: bool) -> Result<u32, String> {
    #[cfg(target_os = "macos")]
    {
        extern "C" {
            fn syncshot_capture_window_number(view: *mut std::ffi::c_void, hide: bool) -> u32;
        }
        let (tx, rx) = std::sync::mpsc::channel();
        window
            .with_webview(move |view| {
                let number = unsafe { syncshot_capture_window_number(view.inner().cast(), hide) };
                let _ = tx.send(number);
            })
            .map_err(|error| error.to_string())?;
        rx.recv().map_err(|_| "Capture window unavailable".into())
    }
    #[cfg(not(target_os = "macos"))]
    {
        if hide {
            window.hide().map_err(|error| error.to_string())?;
        }
        Ok(0)
    }
}

#[cfg(target_os = "macos")]
fn wait_for_window_to_hide(number: u32) -> Result<(), String> {
    extern "C" {
        fn syncshot_window_is_onscreen(number: u32) -> bool;
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_millis(500);
    while number != 0 && unsafe { syncshot_window_is_onscreen(number) } {
        if std::time::Instant::now() >= deadline {
            return Err("Could not hide the SyncShot window before capture".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(4));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
unsafe extern "C" fn receive_preview(context: *mut std::ffi::c_void, data: *const u8, size: usize) {
    use base64::Engine;
    if !context.is_null() && !data.is_null() && (1..=1024 * 1024).contains(&size) {
        let bytes = std::slice::from_raw_parts(data, size);
        let encoded = base64::engine::general_purpose::STANDARD.encode(bytes);
        let preview = &mut *context.cast::<CapturePreview>();
        let url = format!("data:image/jpeg;base64,{encoded}");
        if let Some(channel) = &preview.channel {
            let _ = channel.send(url.clone());
            capture_diagnostic("fullscreen preview-sent");
        }
        // The command may finish before the webview handles its channel.
        preview.data_url = Some(url);
    }
}

fn native_capture_fullscreen_blocking(
    save_dir: &str,
    window: &tauri::WebviewWindow,
    preview: &mut CapturePreview,
) -> Result<String, String> {
    let start = std::time::Instant::now();
    // Keep the rail and WebKit running during ScreenCaptureKit capture. The
    // capture filter excludes the rail by ID, including when it is visible.
    let window_number = capture_window_number(window, false)?;

    // The shortcut already obtained consent. Also guard direct invocations.
    if current_permission_plan() == PermissionPlan::RequestFirst {
        check_and_activate_permission()?;
    }

    let filename = generate_filename("screenshot", "png")?;
    let screenshot_path = PathBuf::from(save_dir).join(&filename);
    let path_str = screenshot_path.to_string_lossy().to_string();

    let mut cmd = Command::new("screencapture");
    // Play the confirmation sound only after the file is ready.
    cmd.arg("-x");
    #[cfg(target_os = "macos")]
    if let Some((display, (x, y, w, h))) = cg_cursor::cursor_display() {
        extern "C" {
            fn syncshot_capture_display_png(
                display_id: u32,
                window_to_exclude: u32,
                path: *const std::ffi::c_char,
                pixels_ready_ms: *mut u64,
                filter_ms: *mut u64,
                used_local: *mut bool,
                context: *mut std::ffi::c_void,
                receive: unsafe extern "C" fn(*mut std::ffi::c_void, *const u8, usize),
            ) -> bool;
        }
        // CGPreflight can stay false for the process lifetime after consent.
        // ScreenCaptureKit checks current authorization itself on every shot.
        // A stale preflight must not force a hide + CLI launch. If the OS
        // refuses the capture, the fallback independently rechecks permission.
        if window_number != 0 {
            use std::os::unix::ffi::OsStrExt;
            // Keep partial encodes out of the outbox scanner.
            let staging = screenshot_path.with_extension("part");
            if let Ok(native_path) = std::ffi::CString::new(staging.as_os_str().as_bytes()) {
                let mut pixels_ready_ms = 0;
                let mut filter_ms = 0;
                let mut used_local = false;
                if unsafe {
                    syncshot_capture_display_png(
                        display,
                        window_number,
                        native_path.as_ptr(),
                        &mut pixels_ready_ms,
                        &mut filter_ms,
                        &mut used_local,
                        std::ptr::from_mut(preview).cast(),
                        receive_preview,
                    )
                } {
                    if let Err(error) = fs::rename(&staging, &screenshot_path) {
                        let _ = fs::remove_file(&staging);
                        return Err(format!("Could not save screenshot: {error}"));
                    }
                    capture_diagnostic(&format!(
                        "fullscreen screencapturekit pixels-ms={} file-ready-ms={} filter-ms={} lookup={}",
                        pixels_ready_ms,
                        start.elapsed().as_millis(),
                        filter_ms,
                        if used_local { "own" } else { "all" },
                    ));
                    return Ok(path_str);
                }
                let _ = fs::remove_file(&staging);
                if preview.data_url.is_some() {
                    // Never replace an already displayed frame with a later one.
                    return Err("Failed to save screenshot".into());
                }
                capture_diagnostic("fullscreen screencapturekit-unavailable");
            }
        }
        cmd.arg(format!("-R{x},{y},{w},{h}"));
    }
    let permission = PermissionCheck::start()?;
    // The CLI cannot exclude a window, so order it out only for the fallback.
    let hidden_number = capture_window_number(window, true)?;
    #[cfg(target_os = "macos")]
    wait_for_window_to_hide(hidden_number)?;
    #[cfg(not(target_os = "macos"))]
    let _ = (hidden_number, window_number);
    let mut child = cmd
        .arg(&path_str)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to run screencapture: {}", e))?;
    permission.finish(&mut child, &screenshot_path)?;
    let output = child
        .wait_with_output()
        .map_err(|e| format!("Failed to wait for screencapture: {}", e))?;

    if output.status.success() && screenshot_path.exists() {
        capture_diagnostic(&format!(
            "fullscreen screencapture file-ready-ms={}",
            start.elapsed().as_millis(),
        ));
        Ok(path_str)
    } else {
        if screenshot_path.exists() {
            let _ = std::fs::remove_file(&screenshot_path);
        }
        Err(capture_failure(
            &String::from_utf8_lossy(&output.stderr),
            "Screenshot failed",
            screen_recording_allowed,
            request_screen_recording_permission,
        ))
    }
}

/// Encode the CoreGraphics bitmap before returning to AppKit. The native
/// caller owns the pixel and ICC buffers for the full duration of this call.
#[cfg(target_os = "macos")]
#[no_mangle]
unsafe extern "C" fn syncshot_write_fullscreen_png(
    path: *const std::ffi::c_char,
    pixels: *mut u8,
    width: u32,
    height: u32,
    profile: *const u8,
    profile_size: usize,
) -> bool {
    use std::os::unix::ffi::OsStrExt;
    let Some(size) = (width as usize)
        .checked_mul(height as usize)
        .and_then(|count| count.checked_mul(4))
        .filter(|size| *size > 0 && *size <= isize::MAX as usize)
    else {
        return false;
    };
    if pixels.is_null() || path.is_null() {
        return false;
    }
    let path = std::ffi::OsStr::from_bytes(std::ffi::CStr::from_ptr(path).to_bytes());
    let pixels = std::slice::from_raw_parts_mut(pixels, size);
    // Display pixels are opaque. Unpremultiply any translucent pixels so the
    // PNG also preserves their colors on displays that return an alpha mask.
    for pixel in pixels.chunks_exact_mut(4) {
        let alpha = u32::from(pixel[3]);
        if alpha > 0 && alpha < 255 {
            for component in &mut pixel[..3] {
                *component = ((u32::from(*component) * 255 + alpha / 2) / alpha).min(255) as u8;
            }
        }
    }
    let mut info = png::Info::with_size(width, height);
    info.color_type = png::ColorType::Rgba;
    if !profile.is_null() && profile_size > 0 {
        info.icc_profile = Some(std::borrow::Cow::Borrowed(std::slice::from_raw_parts(
            profile,
            profile_size,
        )));
    }
    let write = || -> Result<(), png::EncodingError> {
        let mut encoder =
            png::Encoder::with_info(std::io::BufWriter::new(fs::File::create(path)?), info)?;
        encoder.set_filter(png::FilterType::Sub);
        encoder.set_compression(png::Compression::Fast);
        let mut writer = encoder.write_header()?;
        writer.write_image_data(pixels)?;
        writer.finish()
    };
    write().is_ok()
}

/// Play the macOS screenshot sound
#[tauri::command]
pub async fn play_screenshot_sound() -> Result<(), String> {
    // macOS system screenshot sound path
    let sound_path = "/System/Library/Components/CoreAudio.component/Contents/SharedSupport/SystemSounds/system/Screen Capture.aif";

    // Only the worker waits. Dropping a spawned Child would leave one zombie per capture.
    std::thread::spawn(move || {
        let _ = run_sound_player(Command::new("/usr/bin/afplay").arg(sound_path));
    });

    Ok(())
}

fn run_sound_player(player: &mut Command) -> std::io::Result<std::process::ExitStatus> {
    player
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status()
}

#[cfg(test)]
#[test]
fn screenshot_player_collects_even_a_failed_child() {
    for code in [0, 1, 2] {
        let status = run_sound_player(Command::new("/bin/sh").args(["-c", &format!("exit {code}")]))
            .unwrap();
        assert_eq!(status.code(), Some(code));
    }
    assert!(run_sound_player(&mut Command::new("/missing/sound-player")).is_err());
}

/// Get the current mouse cursor position (for determining which screen to open editor on).
///
/// Reads the real cursor location via CoreGraphics (`CGEventGetLocation`), which
/// returns GLOBAL top-left-origin coordinates in points — exactly what the JS
/// multi-monitor hit-test expects. (The old `osascript`/System Events path always
/// errored: System Events has no `mouse` property.)
#[tauri::command]
pub async fn get_mouse_position() -> Result<(f64, f64), String> {
    #[cfg(target_os = "macos")]
    {
        match cg_cursor::cursor_location() {
            Some((x, y)) => Ok((x, y)),
            None => Err("Failed to get mouse position".to_string()),
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        Err("unsupported".into())
    }
}

#[tauri::command]
pub async fn rail_hover_blocks_close(window: tauri::WebviewWindow, idle_ms: u32) -> bool {
    #[cfg(target_os = "macos")]
    {
        window.label() == "main"
            && crate::rail_interaction::hover_blocks_close(&window, idle_ms).await
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, idle_ms);
        false
    }
}

#[tauri::command]
pub fn primary_mouse_button_down() -> bool {
    #[cfg(target_os = "macos")]
    unsafe {
        use objc2::{msg_send, runtime::AnyClass};
        if let Some(event) = AnyClass::get("NSEvent") {
            let buttons: usize = msg_send![event, pressedMouseButtons];
            return buttons & 1 != 0;
        }
    }
    false
}

fn native_capture_window(save_dir: &str) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    if let Some((window, bounds)) = onyx_pane_under_pointer() {
        let window_flag = format!("-l{window}");
        let path = native_capture_blocking(save_dir, &[&window_flag, "-a"])?;
        if let Err(error) = crop_onyx_pane(&path, bounds) {
            let _ = fs::remove_file(&path);
            return Err(error);
        }
        return Ok(path);
    }
    native_capture_blocking(save_dir, &["-i", "-W", "-w"])
}

#[cfg(target_os = "macos")]
fn onyx_pane_under_pointer() -> Option<(u32, [f64; 4])> {
    extern "C" {
        fn syncshot_onyx_pane(bounds: *mut f64) -> u32;
    }
    let mut bounds = [0.0; 4];
    let window = unsafe { syncshot_onyx_pane(bounds.as_mut_ptr()) };
    let [left, top, right, bottom] = bounds;
    (window != 0
        && bounds.iter().all(|value| (0.0..=1.0).contains(value))
        && left < right
        && top < bottom)
        .then_some((window, bounds))
}

#[cfg(target_os = "macos")]
fn crop_onyx_pane(path: &str, [left, top, right, bottom]: [f64; 4]) -> Result<(), String> {
    let image =
        image::open(path).map_err(|error| format!("Could not read Onyx capture: {error}"))?;
    let width = f64::from(image.width());
    let height = f64::from(image.height());
    let x = (left * width).round() as u32;
    let y = (top * height).round() as u32;
    let pane_width = ((right * width).round() as u32).saturating_sub(x);
    let pane_height = ((bottom * height).round() as u32).saturating_sub(y);
    if pane_width == 0 || pane_height == 0 {
        return Err("Onyx pane is outside the captured window".into());
    }
    image
        .crop_imm(x, y, pane_width, pane_height)
        .save(path)
        .map_err(|error| format!("Could not save Onyx pane: {error}"))
}

#[cfg(all(test, target_os = "macos"))]
#[test]
fn onyx_capture_keeps_only_the_selected_pane_pixels() {
    let path = std::env::temp_dir().join(generate_filename("onyx-crop-test", "png").unwrap());
    let contents = image::RgbImage::from_fn(120, 80, |x, y| {
        if (40..80).contains(&x) && (8..64).contains(&y) {
            image::Rgb([0, 0, 255])
        } else {
            image::Rgb([255, 0, 0])
        }
    });
    contents.save(&path).unwrap();
    crop_onyx_pane(path.to_str().unwrap(), [1.0 / 3.0, 0.1, 2.0 / 3.0, 0.8]).unwrap();
    let cropped = image::open(&path).unwrap().into_rgb8();
    fs::remove_file(path).unwrap();
    assert_eq!(cropped.dimensions(), (40, 56));
    assert!(cropped
        .pixels()
        .all(|pixel| *pixel == image::Rgb([0, 0, 255])));
}
