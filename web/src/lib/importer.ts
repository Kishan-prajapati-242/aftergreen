// Opening a saved view in this tab: read the file, check its shape, hash it.
// Reading and hashing take time, so opens can overlap. Each open supersedes
// every open before it, and cancel() (closing the view) supersedes any still
// pending. Only the latest open can report a result or a refusal, so an
// older file never replaces a newer one, raises a stale notice, or reopens a
// closed view.
import { MAX_VIEW_BYTES, REFUSAL_MESSAGES, parseViewText, type RefusalCode, type View } from "./view.ts";

export type ImportRefusal = RefusalCode | "unreadable";
export const IMPORT_MESSAGES: Record<ImportRefusal, string> = { ...REFUSAL_MESSAGES, unreadable: "The file could not be read." };

export interface Opened {
  view: View;
  sha256: string | null;
  bytes: number;
}
export interface FileLike {
  readonly size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
}
export interface ImportHandlers {
  opened: (result: Opened) => void;
  refused: (code: ImportRefusal, pointer: string) => void;
  digest: (bytes: ArrayBuffer) => Promise<string | null>;
}

export function createImporter(h: ImportHandlers) {
  let latest = 0;
  async function open(file: FileLike): Promise<void> {
    const mine = ++latest;
    const current = () => mine === latest;
    if (file.size > MAX_VIEW_BYTES) return h.refused("too_large", "");
    let bytes: ArrayBuffer;
    try {
      bytes = await file.arrayBuffer();
    } catch {
      if (current()) h.refused("unreadable", "");
      return;
    }
    if (!current()) return;
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return h.refused("not_json", "");
    }
    const r = parseViewText(text, bytes.byteLength);
    if (!r.ok) return h.refused(r.code, r.pointer);
    let sha256: string | null;
    try {
      sha256 = await h.digest(bytes);
    } catch {
      sha256 = null;
    }
    if (!current()) return;
    h.opened({ view: r.view, sha256, bytes: bytes.byteLength });
  }
  return {
    open,
    // Supersede every pending open.
    cancel() {
      latest++;
    },
  };
}
