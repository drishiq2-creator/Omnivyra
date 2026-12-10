/**
 * CSV import owner UAT (2026-12-07) - the original file name and an import batch reference, carried with an
 * import so its history and provenance can name the file it came from.
 *
 * ─── THE FILE NAME IS USER CONTENT ────────────────────────────────────────
 * A browser gives `File.name` as the user's own string. It is treated like any other tenant-typed text:
 *   - no path components (a browser should send none; anything before the last / or \ is dropped anyway),
 *   - no control (Cc) or format (Cf: bidi overrides, zero-width) characters, no line/paragraph separators,
 *   - runs of whitespace collapsed, trimmed, and bounded to MAX_IMPORT_FILE_NAME_CHARS code points.
 * The SAME function runs in the browser and again on the server, which never trusts what it is sent.
 * It is recorded ONLY in tenant-scoped places (the tenant's own telemetry event and the tenant's own
 * provenance rows); it is never part of a record, a key, a dedup digest or anything shared across tenants.
 *
 * ─── THE BATCH REFERENCE ──────────────────────────────────────────────────
 * Minted once per FILE in the browser (`imp_` + 24 hex), so a retry of the same file - which gets a new
 * ingestion run id by design - still shares one batch reference. The server accepts only that exact shape.
 *
 * ─── NEVER A REASON TO REFUSE ─────────────────────────────────────────────
 * A malformed reference records nothing; it never refuses or alters an import.
 */

export const MAX_IMPORT_FILE_NAME_CHARS = 120;

const BATCH_REF = /^imp_[0-9a-f]{24}$/;
// Cc (C0 + DEL + C1), Cf (format: bidi controls, zero-width, BOM), and the line/paragraph separators.
const CONTROL_OR_FORMAT = new RegExp(`[\\p{Cc}\\p{Cf}${String.fromCharCode(0x2028, 0x2029)}]`, 'gu');

export interface ImportFileReference {
  fileName: string | null;
  batchRef: string | null;
}

export function sanitizeImportFileName(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const stripped = raw.replace(CONTROL_OR_FORMAT, '');
  const base = stripped.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/\s+/g, ' ').trim();
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return null;
  const chars = Array.from(cleaned);
  return chars.length > MAX_IMPORT_FILE_NAME_CHARS ? chars.slice(0, MAX_IMPORT_FILE_NAME_CHARS).join('') : cleaned;
}

export function isImportBatchRef(v: unknown): v is string {
  return typeof v === 'string' && BATCH_REF.test(v);
}

/** A new batch reference for one chosen file. */
export function newImportBatchRef(): string {
  const bytes = new Uint8Array(12);
  const c = typeof globalThis.crypto !== 'undefined' ? globalThis.crypto : undefined;
  if (c && typeof c.getRandomValues === 'function') {
    c.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return `imp_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The server's reading of `body.importFile`. Returns null when nothing usable was sent; each half is
 * independently sanitized / shape-checked.
 */
export function parseImportFileReference(v: unknown): ImportFileReference | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const fileName = sanitizeImportFileName(o.fileName);
  const batchRef = isImportBatchRef(o.batchRef) ? o.batchRef : null;
  return fileName === null && batchRef === null ? null : { fileName, batchRef };
}
