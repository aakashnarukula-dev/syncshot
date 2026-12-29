import { memo, useState } from "react";
import { toast } from "sonner";
import { Check, Pin, PinOff, Trash2 } from "lucide-react";
import {
  deleteClipboardEntry,
  setClipboardPinned,
  setLocalClipboard,
} from "@/lib/sync/clipboard";
import { useClipboardEntries, useUid } from "@/stores/syncStore";
import type { ClipboardDoc } from "@/lib/sync/types";
import { cn } from "@/lib/utils";
import { relativeTime } from "./ClipboardEntry";

// Cards rendered up front / added per near-bottom scroll. Card heights vary
// (1-4 clamped text lines) so this list windows by capping + growing rather
// than fixed-stride virtualization — 40 text cards are cheap; 200 at once on
// every toggle were not.
const RENDER_CHUNK = 40;
// Grow when the user scrolls within this many px of the rendered bottom.
const GROW_MARGIN_PX = 600;

// Compact copied-text cards for the horizontal shelf. This module pulls in
// lib/sync/clipboard (→ Firebase), so it must only ever be loaded lazily from
// the column — never statically from the launch-critical chunk.
export function ClipboardColumnList() {
  const entries = useClipboardEntries();
  const uid = useUid();
  const [renderCount, setRenderCount] = useState(RENDER_CHUNK);

  if (entries.length === 0) {
    return (
      <div className="flex-1 flex items-center justify-center px-4 text-center">
        <div className="flex flex-col gap-1 rounded-lg bg-card px-3 py-2">
          <p className="text-sm text-foreground">No copied text yet</p>
          <p className="text-xs text-muted-foreground">
            {uid
              ? "Text you copy on paired devices shows up here."
              : "Pair a device to sync your clipboard."}
          </p>
        </div>
      </div>
    );
  }

  const visible = entries.length > renderCount ? entries.slice(0, renderCount) : entries;

  const maybeGrow = (el: HTMLElement) => {
    if (renderCount >= entries.length) return;
    if (el.scrollLeft + el.clientWidth >= el.scrollWidth - GROW_MARGIN_PX) {
      setRenderCount((n) => Math.min(entries.length, n + RENDER_CHUNK));
    }
  };

  return (
    <ul
      data-thumb-scroll
      onScroll={(e) => maybeGrow(e.currentTarget)}
      className="flex-1 min-w-0 overflow-x-auto overflow-y-hidden overscroll-x-contain pb-3 px-3 flex gap-3 items-stretch [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none]"
      style={{ background: "transparent" }}
    >
      {visible.map((entry) => (
        <ClipCard key={entry.id} uid={uid} entry={entry} />
      ))}
    </ul>
  );
}

interface ClipCardProps {
  uid: string | null;
  entry: ClipboardDoc;
}

// Memoized: every Firestore clipboard snapshot re-renders the list, and
// without memo all rendered cards re-rendered with it. Props are stable per
// entry (uid string + the entry doc object, replaced only when it changes).
const ClipCard = memo(function ClipCard({ uid, entry }: ClipCardProps) {
  const [copied, setCopied] = useState(false);
  const [busy, setBusy] = useState(false);

  const recopy = async () => {
    try {
      await setLocalClipboard(entry.text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch (err) {
      toast.error("Couldn't copy", {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const togglePin = async (button: HTMLButtonElement) => {
    if (busy || !uid) return;
    const list = button.closest("[data-thumb-scroll]");
    setBusy(true);
    try {
      const saving = setClipboardPinned(uid, entry.id, !entry.pinned);
      if (!entry.pinned) list?.scrollTo({ left: 0 });
      await saving;
    } catch (err) {
      toast.error("Couldn't update pin", {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!uid || busy || entry.pinned) return;
    try {
      await deleteClipboardEntry(uid, entry.id);
    } catch (err) {
      toast.error("Couldn't delete", {
        description: err instanceof Error ? err.message : String(err),
      });
    }
  };

  return (
    <li
      data-rail-thumbnail
      className={cn(
        "group relative w-60 shrink-0 rounded-lg bg-card p-2.5 text-foreground transition-colors hover:bg-muted",
        entry.pinned && "ring-1 ring-white/25",
      )}
    >
      <button
        type="button"
        onClick={recopy}
        aria-label="Copy this entry to the clipboard"
        className="block w-full text-left cursor-pointer focus-visible:outline-none"
      >
        <p className="line-clamp-4 whitespace-pre-wrap break-words text-xs leading-4 text-foreground">
          {entry.text}
        </p>
        <p className="mt-1.5 flex items-center gap-1.5 text-[10px] text-muted-foreground">
          {copied ? (
            <span className="flex items-center gap-1 text-green-400">
              <Check className="size-3" aria-hidden="true" />
              Copied
            </span>
          ) : (
            <span className="tabular-nums">{relativeTime(entry.createdAt)}</span>
          )}
        </p>
      </button>

      {/* Solid scrim, not backdrop-blur: two always-composited blur layers per
          card on the transparent NSWindow were pure WindowServer tax. */}
      <div className={cn("absolute top-1.5 right-1.5 flex items-center gap-0.5 transition-opacity", !entry.pinned && "opacity-0 rail-action focus-within:opacity-100")}>
        <button
          type="button"
          onClick={(event) => void togglePin(event.currentTarget)}
          disabled={busy}
          aria-label={entry.pinned ? "Unpin entry" : "Pin entry"}
          aria-pressed={entry.pinned}
          className={cn(
            "flex size-5 items-center justify-center rounded bg-secondary cursor-pointer",
            entry.pinned ? "text-primary" : "text-secondary-foreground hover:text-primary",
          )}
        >
          {entry.pinned ? (
            <PinOff className="size-3" aria-hidden="true" />
          ) : (
            <Pin className="size-3" aria-hidden="true" />
          )}
        </button>
        {!entry.pinned && !busy && <button
          type="button"
          onClick={remove}
          aria-label="Delete entry"
          className="flex size-5 items-center justify-center rounded bg-secondary text-secondary-foreground hover:bg-destructive hover:text-destructive-foreground cursor-pointer"
        >
          <Trash2 className="size-3" aria-hidden="true" />
        </button>}
      </div>
    </li>
  );
});
