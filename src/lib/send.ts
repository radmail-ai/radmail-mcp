// Send client — the ONE write this package can make, and only when an operator
// turns it on. Submits a composed email to RadMail's outbound gate
// (POST /api/v1/send on app.radmail.ai) with a SEPARATE, send-scoped key.
//
// ── WHAT DECIDES WHETHER MAIL LEAVES ────────────────────────────────────────
// Not this file and not the calling agent. RadMail runs its own gate on every
// request: the regime scrubber, the suppression list, a deterministic
// checklist, an LLM review, the BEC tier (regulator / government / court /
// bank recipients ALWAYS hold; money / changed-banking / first-contact /
// decision / injection mail is HANDED OFF — see `held` below) and the no-tap
// list (only the owner's own team and established two-way contacts may send
// without a person). Anything else is HELD for a PERSON signed in to the
// RadMail app. This client can only report which of three things happened:
//
//   sent     — RadMail's gate released it; it left the owner's mailbox.
//   held     — waiting for a person. We hand back a link to the app page.
//              `handoff: true` means a HUMAN-ONLY hold (money, changed banking,
//              a decision, injected instructions, a first message to someone
//              new): nobody releases it in RadMail; a person either sends the
//              draft from their own mail or discards it. `handoff: null` = not
//              known (a duplicate of an earlier hold, or a server that did not
//              say) — the app page says which.
//   refused  — not sent and not held (bad input, switched off, no key, …).
//
// ── WHAT THIS FILE MUST NEVER DO ────────────────────────────────────────────
// 🛑 Release a hold. There is no release endpoint on the API (the old confirm
//    route refuses every call since 2026-09-21) and this client never names
//    one. The only URL it ever builds is SEND_PATH. A test reads this file and
//    every URL the client fetches to keep it that way.
// 🛑 Retry. A POST that timed out may have SENT. RadMail de-duplicates an
//    identical retry by content hash, but "retry automatically" is still the
//    wrong reflex on a send; we say "outcome unknown" and point at the app.
// 🛑 Pass the server's response through. Fields are copied by NAME. If the
//    API ever grew a credential on a hold, it would not reach the agent.
// 🛑 Log or echo the key.

import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  openSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, extname, isAbsolute, resolve, sep } from "node:path";

export const DEFAULT_API_URL = "https://app.radmail.ai";
/** The only path this client ever requests. */
export const SEND_PATH = "/api/v1/send";
const TIMEOUT_MS = 30_000;

// ─── attachments ────────────────────────────────────────────────────────────
// The v1 send API takes `attachments: [{ filename, contentType, contentBase64 }]`
// (RadMail src/server/sendapi/service.ts validateSendInput). Its limits, copied
// from src/server/sendapi/types.ts — keep in step with the server:
/** ATTACHMENT_MAX_COUNT on the server. */
export const ATTACHMENT_MAX_COUNT = 10;
/** ATTACHMENT_TOTAL_MAX_BYTES on the server: 3 MiB decoded, summed over every file. */
export const ATTACHMENT_TOTAL_MAX_BYTES = 3 * 1024 * 1024;

/** One file the caller asked to attach: a local path, read by THIS server. */
export interface AttachmentRequest {
  path: string;
  filename?: string;
  contentType?: string;
}

/** One attachment exactly as the v1 API reads it. */
export interface WireAttachment {
  filename: string;
  contentType: string;
  contentBase64: string;
}

const CONTENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  svg: "image/svg+xml",
  csv: "text/csv",
  txt: "text/plain",
  md: "text/markdown",
  html: "text/html",
  htm: "text/html",
  json: "application/json",
  xml: "application/xml",
  zip: "application/zip",
  ics: "text/calendar",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

/** Content type from a filename's extension; application/octet-stream when unknown. PURE. */
export function contentTypeFor(filename: string): string {
  const ext = extname(filename).slice(1).toLowerCase();
  return CONTENT_TYPES[ext] ?? "application/octet-stream";
}

/**
 * The size the SERVER counts for a file of `bytes` bytes: it measures
 * floor(base64Length * 3 / 4), padding included, i.e. 3 * ceil(bytes / 3).
 * Checking with the same arithmetic means a file we pass is never one it refuses.
 */
export function serverCountedBytes(bytes: number): number {
  return 3 * Math.ceil(bytes / 3);
}

export type LoadAttachmentsResult =
  | { ok: true; attachments: WireAttachment[]; sources: string[]; totalBytes: number }
  | { ok: false; error: string; detail: string };

/** The env var naming the only folders attachments may come from. */
export const ATTACHMENT_ROOTS_ENV = "RADMAIL_ATTACHMENT_ROOTS";

/**
 * The operator's attachment roots, each realpath'd. Colon-separated absolute
 * folders; a relative or missing entry is dropped. Empty = attachments OFF.
 */
export function attachmentRoots(env: NodeJS.ProcessEnv = process.env): Array<{ raw: string; real: string }> {
  const out: Array<{ raw: string; real: string }> = [];
  for (const part of (env[ATTACHMENT_ROOTS_ENV] ?? "").split(":")) {
    const raw = part.trim();
    if (!raw || !isAbsolute(raw)) continue;
    try {
      const real = realpathSync(raw);
      if (statSync(real).isDirectory()) out.push({ raw: resolve(raw), real });
    } catch {
      // a root that does not exist allows nothing
    }
  }
  return out;
}

/** Is `p` the folder `root` or inside it? Separator-safe: /foo/bar-evil is not inside /foo/bar. PURE. */
export function isInside(p: string, root: string): boolean {
  if (p === root) return true;
  return p.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * Any path segment (below whichever root `p` sits in, or the whole path when it
 * sits in none) that starts with "." — a hidden file or folder, ".", or "..".
 */
function dotSegment(p: string, roots: string[]): string | null {
  const root = roots.filter((r) => isInside(p, r)).sort((x, y) => y.length - x.length)[0];
  const rest = root ? p.slice(root.length) : p;
  return rest.split(sep).find((seg) => seg.startsWith(".")) ?? null;
}

/**
 * Read at most `cap + 1` bytes from an open handle, so a file that grew, a
 * device or anything endless can never be read past the budget. Exported for
 * tests.
 */
export function readCapped(fd: number, cap: number): Buffer {
  const want = cap + 1;
  const buf = Buffer.alloc(want);
  let got = 0;
  while (got < want) {
    const n = readSync(fd, buf, got, want - got, null);
    if (n === 0) break;
    got += n;
  }
  return buf.subarray(0, got);
}

/**
 * Read local files into the API's attachment shape. Refuses — before anything
 * is sent — when the operator set no RADMAIL_ATTACHMENT_ROOTS; a relative path;
 * a path whose real location (symlinks resolved) is outside every root; any
 * hidden ("."-prefixed) segment, before or after resolving; a missing file; a
 * directory, FIFO, device or anything not a regular file; an empty file; more
 * than ATTACHMENT_MAX_COUNT files; or a total over ATTACHMENT_TOTAL_MAX_BYTES.
 * Each file is opened ONCE; type and size come from that handle (fstat) and at
 * most the remaining budget + 1 byte is read from it.
 */
export function loadAttachments(reqs: AttachmentRequest[], env: NodeJS.ProcessEnv = process.env): LoadAttachmentsResult {
  const fail = (error: string, detail: string): LoadAttachmentsResult => ({
    ok: false,
    error,
    detail: `${detail} Nothing was sent.`,
  });
  const roots = attachmentRoots(env);
  if (roots.length === 0) {
    return fail(
      "attachments_not_enabled",
      `This server sends no attachments until its operator sets ${ATTACHMENT_ROOTS_ENV} to the folder(s) files may be ` +
        "attached from (colon-separated absolute paths) and restarts it.",
    );
  }
  if (reqs.length > ATTACHMENT_MAX_COUNT) {
    return fail("too_many_attachments", `${reqs.length} attachments; RadMail accepts at most ${ATTACHMENT_MAX_COUNT}.`);
  }
  const rawRoots = roots.flatMap((r) => [r.raw, r.real]);
  const realRoots = roots.map((r) => r.real);
  const attachments: WireAttachment[] = [];
  const sources: string[] = [];
  let total = 0;
  for (const req of reqs) {
    const p = req.path;
    if (!isAbsolute(p)) return fail("attachment_path_not_absolute", `Attachment path "${p}" is not absolute; give the full path.`);
    const asked = resolve(p);
    if (dotSegment(asked, rawRoots) !== null || p.split(sep).some((seg) => seg === "." || seg === "..")) {
      return fail("attachment_hidden_path", `"${p}" goes through a hidden ("."-named) file or folder; those are never attached.`);
    }
    let real: string;
    try {
      real = realpathSync(asked);
    } catch {
      return fail("attachment_not_found", `No file at "${p}".`);
    }
    if (!realRoots.some((r) => isInside(real, r))) {
      return fail(
        "attachment_outside_roots",
        `"${p}" is not inside a folder this server may attach from (${ATTACHMENT_ROOTS_ENV}). Copy the file into one first.`,
      );
    }
    if (dotSegment(real, realRoots) !== null) {
      return fail("attachment_hidden_path", `"${p}" resolves through a hidden ("."-named) file or folder; those are never attached.`);
    }
    let fd: number;
    try {
      // O_NONBLOCK: opening a FIFO must not wait for a writer. O_NOFOLLOW: the
      // resolved path must not have been swapped for a symlink since.
      fd = openSync(real, fsConstants.O_RDONLY | fsConstants.O_NONBLOCK | fsConstants.O_NOFOLLOW);
    } catch (e) {
      return fail("attachment_unreadable", `Could not open "${p}" (${e instanceof Error ? e.message : String(e)}).`);
    }
    let buf: Buffer;
    try {
      const st = fstatSync(fd);
      if (st.isDirectory()) return fail("attachment_is_directory", `"${p}" is a directory, not a file.`);
      if (!st.isFile()) return fail("attachment_not_a_file", `"${p}" is not a regular file.`);
      const remaining = ATTACHMENT_TOTAL_MAX_BYTES - total;
      // Largest raw size the server would still count within the remaining budget.
      const cap = Math.floor(remaining / 3) * 3;
      buf = readCapped(fd, cap);
      if (buf.length > cap) {
        return fail(
          "attachments_too_large",
          `Attachments total more than ${ATTACHMENT_TOTAL_MAX_BYTES} bytes (3 MiB), RadMail's limit for one email ` +
            `(reached at "${p}"). Send a smaller file or share a link instead.`,
        );
      }
    } catch (e) {
      return fail("attachment_unreadable", `Could not read "${p}" (${e instanceof Error ? e.message : String(e)}).`);
    } finally {
      closeSync(fd);
    }
    if (buf.length === 0) return fail("attachment_empty", `"${p}" is empty; RadMail refuses an empty attachment.`);
    total += serverCountedBytes(buf.length);
    const filename = req.filename?.trim() || basename(real);
    if (filename.startsWith(".") || /[\\/]/.test(filename)) {
      return fail("attachment_bad_filename", `Attachment name "${filename}" may not start with "." or contain a slash.`);
    }
    attachments.push({
      filename,
      contentType: req.contentType?.trim() || contentTypeFor(filename),
      contentBase64: buf.toString("base64"),
    });
    sources.push(real);
  }
  return { ok: true, attachments, sources, totalBytes: total };
}

export interface SendConfig {
  apiKey: string;
  apiUrl: string;
}

/**
 * Has the operator asked for the send tool on THIS server? Both must be true:
 * the explicit opt-in flag, and a local transport (decided by the caller — the
 * hosted HTTP entry never passes it through).
 */
export function sendToolRequested(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.RADMAIL_SEND_TOOL?.trim() === "1";
}

/** The send-scoped key, or null. Deliberately NOT RADMAIL_API_KEY (the read key). */
export function getSendConfig(env: NodeJS.ProcessEnv = process.env): SendConfig | null {
  const apiKey = env.RADMAIL_SEND_API_KEY?.trim();
  if (!apiKey) return null;
  const apiUrl = (env.RADMAIL_API_URL?.trim() || DEFAULT_API_URL).replace(/\/+$/, "");
  return { apiKey, apiUrl };
}

export interface SendInput {
  from: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  markdown: string;
  inReplyTo?: string;
  requestedBy?: string;
  idempotencyKey?: string;
  attachments?: WireAttachment[];
}

export type SendOutcome =
  | {
      outcome: "sent";
      requestId: string | null;
      sendId: string | null;
      duplicate: boolean;
    }
  | {
      outcome: "held";
      requestId: string | null;
      tier: string | null;
      holdReasons: string[];
      reviewUrl: string;
      expiresAt: string | null;
      handoff: boolean | null;
      handoffClasses: string[];
      duplicate: boolean;
    }
  | {
      outcome: "refused";
      httpStatus: number | null;
      error: string;
      detail: string;
    };

// ─── fetch seam (tests swap this; production uses global fetch) ─────────────
type FetchLike = (url: string, init: RequestInit) => Promise<Response>;
let fetchImpl: FetchLike = (url, init) => globalThis.fetch(url, init);

/** Test-only: inject a mock fetch (pass null to restore global fetch). */
export function __setSendFetchForTests(f: FetchLike | null): void {
  fetchImpl = f ?? ((url, init) => globalThis.fetch(url, init));
}

const REVIEW_PATH_RE = /^\/sends\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The app page where the owner releases a hold. Only ever a /sends link. PURE. */
export function reviewUrlFor(apiUrl: string, reviewPath: unknown): string {
  return typeof reviewPath === "string" && REVIEW_PATH_RE.test(reviewPath)
    ? `${apiUrl}${reviewPath}`
    : `${apiUrl}/sends`;
}

const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/** The human-only classes RadMail names on a hand-off. Copied by NAME, never passed through. */
export const HANDOFF_CLASSES = ["money", "changed-banking", "decision", "first-contact", "injection"] as const;
const handoffClassList = (v: unknown): string[] =>
  Array.isArray(v) ? HANDOFF_CLASSES.filter((c) => v.includes(c)) : [];
const strList = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 20) : [];

/** Plain-language refusals for the statuses an operator can fix. */
function refusalDetail(status: number, error: string, detail: string | null): string {
  if (status === 404 && error === "send_api_disabled") {
    return "Sending through the API is switched off on this RadMail deployment (RADMAIL_SEND_API_ENABLED). Nothing was sent.";
  }
  if (status === 401) {
    return "RadMail rejected RADMAIL_SEND_API_KEY (missing, malformed, or revoked). Nothing was sent.";
  }
  if (status === 403 && error.startsWith("missing_scope")) {
    return "RADMAIL_SEND_API_KEY does not carry the `send` scope. Mint a key with send scope in RadMail settings. Nothing was sent.";
  }
  return detail ?? `RadMail refused the send (${status} ${error}). Nothing was sent.`;
}

/** Map one /v1/send response to an outcome. PURE — every branch is pinned. */
export function mapSendResponse(status: number, body: Record<string, unknown> | null, apiUrl: string): SendOutcome {
  const b = body ?? {};
  const st = str(b.status);
  if (status === 201 && st === "sent") {
    return { outcome: "sent", requestId: str(b.requestId), sendId: str(b.sendId), duplicate: false };
  }
  if (status === 202 && st === "held") {
    return {
      outcome: "held",
      requestId: str(b.requestId),
      tier: str(b.tier),
      holdReasons: strList(b.holdReasons),
      reviewUrl: reviewUrlFor(apiUrl, b.reviewPath),
      expiresAt: str(b.expiresAt),
      handoff: typeof b.handoff === "boolean" ? b.handoff : null,
      handoffClasses: b.handoff === true ? handoffClassList(b.handoffClasses) : [],
      duplicate: false,
    };
  }
  if (status === 200 && st === "duplicate") {
    // An identical request already ran. Report what it became; never re-send.
    const prior = str(b.priorStatus);
    const requestId = str(b.requestId);
    if (prior === "sent" || prior === "releasing") {
      return { outcome: "sent", requestId, sendId: str(b.sendId), duplicate: true };
    }
    if (prior === "held") {
      return {
        outcome: "held",
        requestId,
        tier: null,
        holdReasons: [],
        reviewUrl: reviewUrlFor(apiUrl, requestId ? `/sends/${requestId}` : null),
        expiresAt: null,
        handoff: null,
        handoffClasses: [],
        duplicate: true,
      };
    }
    if (prior === "handed_off") {
      return {
        outcome: "refused",
        httpStatus: status,
        error: "duplicate_of_handed_off",
        detail:
          "An identical request was already handed to a person to send from their own mail. RadMail did not send it " +
          "and will not; nothing was re-sent. Do not submit it again.",
      };
    }
    return {
      outcome: "refused",
      httpStatus: status,
      error: `duplicate_of_${prior ?? "unknown"}`,
      detail: `An identical request already ran and ended as "${prior ?? "unknown"}". Nothing was re-sent.`,
    };
  }
  const error = str(b.error) ?? `http_${status}`;
  return {
    outcome: "refused",
    httpStatus: status,
    error,
    detail: refusalDetail(status, error, str(b.detail)),
  };
}

/** Submit one email. Never throws; never retries. */
export async function submitSend(input: SendInput, cfg: SendConfig): Promise<SendOutcome> {
  const url = `${cfg.apiUrl}${SEND_PATH}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cfg.apiKey}`,
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (input.idempotencyKey) headers["Idempotency-Key"] = input.idempotencyKey;
  const payload = {
    from: input.from,
    to: input.to,
    cc: input.cc ?? [],
    bcc: input.bcc ?? [],
    subject: input.subject,
    markdown: input.markdown,
    ...(input.inReplyTo ? { inReplyTo: input.inReplyTo } : {}),
    ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
    requestedBy: input.requestedBy ?? "radmail-mcp send_email",
  };

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  let res: Response;
  try {
    res = await fetchImpl(url, { method: "POST", headers, body: JSON.stringify(payload), signal: ctrl.signal });
  } catch (e) {
    const timedOut = e instanceof Error && e.name === "AbortError";
    return {
      outcome: "refused",
      httpStatus: null,
      error: timedOut ? "outcome_unknown_timeout" : "network_error",
      detail: timedOut
        ? `RadMail did not answer within ${TIMEOUT_MS / 1000}s, so this server cannot tell whether the email left. ` +
          `Check ${cfg.apiUrl}/sends before trying again; an identical retry is de-duplicated by RadMail and will report what happened.`
        : `Could not reach RadMail at ${cfg.apiUrl}. Nothing is known to have been sent.`,
    };
  } finally {
    clearTimeout(timer);
  }

  let body: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = await res.json();
    body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    body = null;
  }
  return mapSendResponse(res.status, body, cfg.apiUrl);
}
