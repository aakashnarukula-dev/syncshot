import { invoke } from "@tauri-apps/api/core";
import { useSyncStore } from "@/stores/syncStore";
import { cloudScreenshotId, cloudScreenshotPath, screenshotById } from "./order";
import type { ScreenshotDragSource } from "./screenshots";

// Park only completed, unowned temporary files. A visible tile takes exclusive
// ownership again. OS drop targets get separate links with independent cleanup.
const MAX_FILES = 12;
const MAX_BYTES = 48 * 1024 * 1024;
const IDLE_MS = 120_000;
type Stat = { size: number; mtimeMs: number };
type Entry = {
  source: ScreenshotDragSource;
  fullPath: string;
  stat: Stat;
  expires: number;
  timer: ReturnType<typeof setTimeout>;
};
const idle = new Map<string, Entry>();
let bytes = 0;
let session = 0;

export function dragFileSession() { return session; }
export function hasDragFile(path: string) { return idle.has(path); }

function version(path: string) {
  const id = cloudScreenshotId(path);
  const { uid, screenshots } = useSyncStore.getState();
  if (!id || !uid) return;
  const doc = screenshotById(screenshots, id);
  if (doc?.device?.uid !== uid || !doc.sha256 || doc.status !== "full" ||
      cloudScreenshotPath(id, doc.sha256) !== path) return;
  return doc.fullPath;
}

function remove(path: string) {
  const entry = idle.get(path);
  if (entry) {
    idle.delete(path);
    bytes -= entry.stat.size;
    clearTimeout(entry.timer);
  }
  return entry;
}

function discard(source: ScreenshotDragSource) {
  return invoke("delete_file", { path: source.path }).catch(() => {});
}

function evict(path: string) {
  const entry = remove(path);
  if (entry) void discard(entry.source);
}

export function clearDragFiles() {
  session++;
  for (const path of idle.keys()) evict(path);
}

useSyncStore.subscribe((state, previous) => {
  if (state.uid !== previous.uid) clearDragFiles();
  else if (state.screenshots !== previous.screenshots) {
    for (const [path, entry] of idle) {
      if (version(path) !== entry.fullPath) evict(path);
    }
  }
});

async function stat(source: ScreenshotDragSource) {
  return invoke<Stat>("stat_file", { path: source.path }).catch(() => null);
}

// False means ownership stays with the caller, including on a failed stat.
export async function parkDragFile(path: string, source: ScreenshotDragSource, owner: number) {
  if (!source.temporary || session !== owner) return false;
  const fullPath = version(path);
  if (!fullPath) return false;
  const info = await stat(source);
  if (!info || !Number.isSafeInteger(info.size) || info.size <= 0 || info.size > MAX_BYTES ||
      session !== owner || fullPath !== version(path) || idle.has(path)) return false;
  while (idle.size >= MAX_FILES || bytes + info.size > MAX_BYTES) {
    evict(idle.keys().next().value!);
  }
  const timer = setTimeout(() => evict(path), IDLE_MS);
  idle.set(path, { source, fullPath, stat: info, expires: Date.now() + IDLE_MS, timer });
  bytes += info.size;
  return true;
}

// The disk check must bypass the network queue, even during two slow downloads.
export function takeDragFile(path: string): Promise<ScreenshotDragSource | null> | undefined {
  const entry = remove(path);
  if (!entry) return;
  const owner = session;
  return stat(entry.source).then(info => {
    if (info && info.size === entry.stat.size && info.mtimeMs === entry.stat.mtimeMs &&
        session === owner && Date.now() < entry.expires && version(path) === entry.fullPath) {
      return entry.source;
    }
    void discard(entry.source);
    return null;
  });
}
