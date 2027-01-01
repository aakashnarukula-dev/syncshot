import { invoke } from "@tauri-apps/api/core";
import type { ScreenshotDoc } from "./types";

/** Local timing only. The server timestamp correlates phases without logging
 * document IDs, account IDs, URLs or screenshot contents. */
export function recordPhoneScreenshotTiming(
  item: ScreenshotDoc,
  phase: "preview-painted" | "original-loaded",
) {
  if (item.device?.platform !== "android" || !Number.isSafeInteger(item.createdAt)) return;
  const at = Date.now();
  void invoke("drag_diagnostic", {
    stage: `phone-${phase} created-ms=${item.createdAt} at-ms=${at}`,
  }).catch(() => {});
}
