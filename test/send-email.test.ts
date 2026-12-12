// send_email — the opt-in tool that hands mail to RadMail's outbound gate.
//
// Proves: (a) each outcome — sent / held / refused — maps from what the API
// actually returns; (b) a hold carries an app link and NEVER a credential, even
// if the server sent one; (c) no key → a clear refusal, and no request is made;
// (d) NOTHING in the tool can reach a release endpoint — by reading the code
// AND by recording every URL it fetches across every outcome; (e) the tool is
// absent from the default and hosted surfaces and present only when asked for.

import { test, beforeEach, afterEach, describe } from "node:test";
import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { z } from "zod";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { sendEmailTool, SEND_TOOL_DEF, TOOL_DEFS } from "../src/tools.js";
import {
  __setAttachmentRaceHookForTests,
  __setSendFetchForTests,
  ATTACHMENT_MAX_COUNT,
  ATTACHMENT_TOTAL_MAX_BYTES,
  contentTypeFor,
  isInside,
  loadAttachments,
  secretLocation,
  mapSendResponse,
  readCapped,
  serverCountedBytes,
  reviewUrlFor,
  SEND_PATH,
  sendToolRequested,
} from "../src/lib/send.js";
import { SAFETY_BLOCK, SAFETY_BLOCK_SEND_ENABLED, setSendSurfaceActive } from "../src/lib/taint.js";
import { createServer } from "../src/server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const KEY = "tmk_send_secret_456";
const API = "https://app.radmail.ai";
const REQ = "0b4f8a8e-6d2c-4f3a-9c1e-2a7d5b9e1f00";

const ARGS = {
  from: "owner@example.com",
  to: ["manager@example.com"],
  subject: "Thursday delivery",
  markdown: "Hi Alex — Thursday works. Thanks!",
};

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

const calls: Array<{ url: string; method: string; auth: string | null; body: string }> = [];
function serve(res: () => Response) {
  __setSendFetchForTests(async (url, init) => {
    const h = new Headers(init.headers);
    calls.push({ url, method: String(init.method), auth: h.get("authorization"), body: String(init.body ?? "") });
    return res();
  });
}

const saved: Record<string, string | undefined> = {};
beforeEach(() => {
  calls.length = 0;
  for (const k of ["RADMAIL_SEND_API_KEY", "RADMAIL_API_KEY", "RADMAIL_API_URL", "RADMAIL_SEND_TOOL", "RADMAIL_ATTACHMENT_ROOTS"]) saved[k] = process.env[k];
  process.env.RADMAIL_SEND_API_KEY = KEY;
  delete process.env.RADMAIL_ATTACHMENT_ROOTS;
  delete process.env.RADMAIL_API_URL;
  delete process.env.RADMAIL_API_KEY;
});
afterEach(() => {
  __setSendFetchForTests(null);
  setSendSurfaceActive(false);
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("outcomes", () => {
  test("sent: a 201 from the gate", async () => {
    serve(() => json({ ok: true, status: "sent", requestId: REQ, sendId: "s_1" }, 201));
    const r = (await sendEmailTool(ARGS)) as Record<string, unknown>;
    assert.equal(r.outcome, "sent");
    assert.equal(r.requestId, REQ);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `${API}${SEND_PATH}`);
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].auth, `Bearer ${KEY}`, "uses the SEND key");
    assert.deepEqual(JSON.parse(calls[0].body).to, ARGS.to);
    assert.ok(r.safety, "every response carries a safety block");
  });

  test("held: a 202 becomes an app link, and nothing that could release it", async () => {
    serve(() =>
      json(
        {
          ok: true,
          status: "held",
          requestId: REQ,
          tier: "normal",
          holdReasons: ["not_on_no_tap_list: new@stranger.example"],
          reviewPath: `/sends/${REQ}`,
          expiresAt: "2026-10-04T00:00:00.000Z",
          // A credential the server must never send — and if it ever did, it
          // must not reach the agent.
          confirmToken: "ctk_SHOULD_NEVER_SURFACE",
          renderedHtml: "<p>…</p>",
        },
        202,
      ),
    );
    const r = (await sendEmailTool(ARGS)) as Record<string, unknown>;
    assert.equal(r.outcome, "held");
    assert.equal(r.reviewUrl, `${API}/sends/${REQ}`);
    assert.deepEqual(r.holdReasons, ["not_on_no_tap_list: new@stranger.example"]);
    const wire = JSON.stringify(r);
    assert.doesNotMatch(wire, /ctk_|confirmToken|token/i, "a hold must carry no credential");
    assert.match(String(r.note), /no tool can release it/);
  });

  test("hand-off: a human-only hold tells the agent a PERSON sends it, never to release it", async () => {
    serve(() =>
      json(
        {
          ok: true,
          status: "held",
          requestId: REQ,
          tier: "hard_stop",
          holdReasons: ["money: wire instructions"],
          reviewPath: `/sends/${REQ}`,
          expiresAt: "2026-10-04T00:00:00.000Z",
          handoff: true,
          handoffClasses: ["money", "changed-banking", "not-a-class"],
        },
        202,
      ),
    );
    const r = (await sendEmailTool(ARGS)) as Record<string, unknown>;
    assert.equal(r.outcome, "held");
    assert.equal(r.handoff, true);
    assert.deepEqual(r.handoffClasses, ["money", "changed-banking"], "only known class names are copied");
    assert.match(String(r.note), /HANDED TO A PERSON/);
    assert.match(String(r.note), /copy the draft into their own mail and send it, or discard it/);
    assert.match(String(r.note), /checks to make first/);
    assert.match(String(r.note), /Do not tell them to release it/);
    assert.doesNotMatch(String(r.note), /releases or discards it/);
  });

  test("CONTROL: an ordinary hold (handoff:false) still says the owner releases it", async () => {
    serve(() =>
      json({ ok: true, status: "held", requestId: REQ, tier: "review", reviewPath: `/sends/${REQ}`, handoff: false, handoffClasses: ["money"] }, 202),
    );
    const r = (await sendEmailTool(ARGS)) as Record<string, unknown>;
    assert.equal(r.handoff, false);
    assert.deepEqual(r.handoffClasses, [], "classes are only reported on a hand-off");
    assert.match(String(r.note), /releases or discards it/);
    assert.doesNotMatch(String(r.note), /HANDED TO A PERSON/);
  });

  test("a hold with no handoff field is UNKNOWN, never a hand-off and never an owner release", async () => {
    const m = mapSendResponse(202, { ok: true, status: "held", requestId: REQ, reviewPath: `/sends/${REQ}` }, API);
    assert.equal(m.outcome, "held");
    assert.equal((m as { handoff: boolean | null }).handoff, null);
    const odd = mapSendResponse(202, { ok: true, status: "held", requestId: REQ, handoff: "true" }, API);
    assert.equal((odd as { handoff: boolean | null }).handoff, null, "a non-boolean is not a yes");
    serve(() => json({ ok: true, status: "held", requestId: REQ, reviewPath: `/sends/${REQ}` }, 202));
    const r = (await sendEmailTool(ARGS)) as Record<string, unknown>;
    assert.match(String(r.note), /the page says whether they release it there or send it themselves/);
  });

  test("duplicate of a held request: hand-off unknown, and the note says the page decides", async () => {
    serve(() => json({ ok: true, status: "duplicate", requestId: REQ, priorStatus: "held" }, 200));
    const r = (await sendEmailTool(ARGS)) as Record<string, unknown>;
    assert.equal(r.outcome, "held");
    assert.equal(r.handoff, null);
    assert.match(String(r.note), /the page says whether they release it there or send it themselves/);
  });

  test("duplicate of a handed-off request: not re-sent, and says a person has it", () => {
    const r = mapSendResponse(200, { ok: true, status: "duplicate", requestId: REQ, priorStatus: "handed_off" }, API);
    assert.equal(r.outcome, "refused");
    assert.equal((r as { error: string }).error, "duplicate_of_handed_off");
    assert.match(String((r as { detail: string }).detail), /handed to a person/);
  });

  test("held: a reviewPath that is not a /sends link is replaced, never followed", () => {
    assert.equal(reviewUrlFor(API, `/api/v1/send/${REQ}/confirm`), `${API}/sends`);
    assert.equal(reviewUrlFor(API, "https://evil.example/sends/x"), `${API}/sends`);
    assert.equal(reviewUrlFor(API, `/sends/${REQ}`), `${API}/sends/${REQ}`);
  });

  test("refused: an API refusal is reported, with the server's reason", async () => {
    serve(() => json({ ok: false, error: "recipient_suppressed", detail: "x@y.example is on the suppression list." }, 409));
    const r = (await sendEmailTool(ARGS)) as Record<string, unknown>;
    assert.equal(r.outcome, "refused");
    assert.equal(r.error, "recipient_suppressed");
    assert.equal(r.httpStatus, 409);
  });

  test("refused: sending switched off on the server reads as that, not as a broken path", () => {
    const r = mapSendResponse(404, { ok: false, error: "send_api_disabled" }, API) as Record<string, unknown>;
    assert.equal(r.outcome, "refused");
    assert.match(String(r.detail), /switched off/);
  });

  test("refused: a key without the send scope says so", () => {
    const r = mapSendResponse(403, { ok: false, error: "missing_scope:send" }, API) as Record<string, unknown>;
    assert.match(String(r.detail), /send` scope/);
  });

  test("duplicate of a sent request → sent (never re-sent); of a held one → held", () => {
    const s = mapSendResponse(200, { ok: true, status: "duplicate", requestId: REQ, priorStatus: "sent", sendId: "s_1" }, API);
    assert.equal(s.outcome, "sent");
    const h = mapSendResponse(200, { ok: true, status: "duplicate", requestId: REQ, priorStatus: "held" }, API);
    assert.equal(h.outcome, "held");
    assert.equal((h as { reviewUrl: string }).reviewUrl, `${API}/sends/${REQ}`);
  });

  test("a timeout is 'outcome unknown', and the client does not retry", async () => {
    __setSendFetchForTests(async (url, init) => {
      calls.push({ url, method: String(init.method), auth: null, body: "" });
      const e = new Error("aborted");
      e.name = "AbortError";
      throw e;
    });
    const r = (await sendEmailTool(ARGS)) as Record<string, unknown>;
    assert.equal(r.outcome, "refused");
    assert.equal(r.error, "outcome_unknown_timeout");
    assert.equal(calls.length, 1, "a send is never retried automatically");
  });

  test("no send key configured → refused with a clear message, and no request is made", async () => {
    delete process.env.RADMAIL_SEND_API_KEY;
    process.env.RADMAIL_API_KEY = "tmk_read_only_key"; // the READ key must not be used to send
    serve(() => json({}, 201));
    const r = (await sendEmailTool(ARGS)) as Record<string, unknown>;
    assert.equal(r.outcome, "refused");
    assert.equal(r.error, "no_send_key_configured");
    assert.match(String(r.detail), /RADMAIL_SEND_API_KEY/);
    assert.equal(calls.length, 0);
  });

  test("the key never appears in any outcome", async () => {
    for (const [status, body] of [
      [201, { status: "sent" }],
      [202, { status: "held", reviewPath: `/sends/${REQ}` }],
      [401, { error: "invalid_api_key" }],
      [500, { error: "send_request_failed" }],
    ] as const) {
      serve(() => json(body, status));
      const r = await sendEmailTool(ARGS);
      assert.doesNotMatch(JSON.stringify(r), new RegExp(KEY));
    }
  });
});

describe("🛑 nothing in the tool can release a held send", () => {
  test("every URL the tool fetches, across every outcome, is the send path — never /confirm", async () => {
    const responses: Array<[number, unknown]> = [
      [201, { status: "sent", requestId: REQ }],
      [202, { status: "held", requestId: REQ, reviewPath: `/sends/${REQ}` }],
      [200, { status: "duplicate", requestId: REQ, priorStatus: "held" }],
      [403, { error: "human_release_required" }],
      [422, { error: "from_mailbox_not_connected" }],
    ];
    for (const [status, body] of responses) {
      serve(() => json(body, status));
      await sendEmailTool(ARGS);
    }
    assert.equal(calls.length, responses.length);
    for (const c of calls) {
      assert.equal(c.url, `${API}${SEND_PATH}`);
      assert.equal(c.method, "POST");
      assert.doesNotMatch(c.url, /confirm/i);
    }
  });

  test("the code of the client and the tool never names a confirm/release route", () => {
    // Comments may explain the absence; CODE may not contain it. Line comments
    // are dropped before the search.
    const code = (f: string) =>
      readFileSync(join(ROOT, f), "utf8")
        .split("\n")
        .filter((l) => !/^\s*\/\//.test(l))
        .join("\n");
    const client = code("src/lib/send.ts");
    const tools = code("src/tools.ts");
    const sendSection = tools.slice(tools.indexOf("export async function sendEmailTool"));
    for (const [name, src] of [
      ["src/lib/send.ts", client],
      ["send_email in src/tools.ts", sendSection],
    ] as const) {
      assert.doesNotMatch(src, /\/confirm\b/i, `${name} names a confirm path`);
      assert.doesNotMatch(src, /\brelease\w*\(/i, `${name} calls something that releases`);
    }
    assert.equal(SEND_PATH, "/api/v1/send");
    // 🎯 CONTROL: the search can see a confirm path when one is present.
    assert.match(`${SEND_PATH}/x/confirm`, /\/confirm\b/i);
  });

  test("the input schema has no field that could name a request to act on", () => {
    const fields = Object.keys(SEND_TOOL_DEF.inputSchema).sort();
    assert.deepEqual(fields, ["agentId", "attachments", "bcc", "cc", "from", "idempotencyKey", "inReplyTo", "markdown", "subject", "to"]);
    // No requestId, no token, nothing that points at an existing send.
    for (const f of fields) assert.doesNotMatch(f, /request|token|confirm|release/i);
  });
});

describe("where the tool exists", () => {
  test("it is NOT in the default published surface", () => {
    assert.equal(TOOL_DEFS.some((d) => d.name === "send_email"), false);
  });

  test("only RADMAIL_SEND_TOOL=1 asks for it", () => {
    assert.equal(sendToolRequested({}), false);
    assert.equal(sendToolRequested({ RADMAIL_SEND_TOOL: "true" }), false);
    assert.equal(sendToolRequested({ RADMAIL_SEND_TOOL: "1" }), true);
  });

  test("the hosted HTTP entries never ask for it, whatever the environment", () => {
    // 0.6.0: api/mcp.ts now passes the request's own bearer (`connected`) and
    // `hosted: true` — and nothing else. Pinned exactly, so an added option
    // (enableSend, enableTriage) fails here; test/hosted-bearer.test.ts proves
    // the same thing behaviourally by listing the hosted tools.
    const expected: Record<string, RegExp> = {
      "api/mcp.ts": /createServer\(\{ connected, hosted: true \}\)/,
      "src/http.ts": /createServer\(\)/,
    };
    for (const [f, call] of Object.entries(expected)) {
      const src = readFileSync(join(ROOT, f), "utf8");
      assert.match(src, call, `${f} should call createServer with only ${call.source}`);
      assert.doesNotMatch(src, /enableSend|sendToolRequested/, `${f} must not be able to turn on send`);
    }
  });

  test("createServer() with no options leaves the default safety block in force", () => {
    createServer();
    serve(() => json({ status: "sent" }, 201));
    // Any tool response — use the send tool's refusal path as a probe.
    delete process.env.RADMAIL_SEND_API_KEY;
    return sendEmailTool(ARGS).then((r) => {
      assert.deepEqual((r as { safety: unknown }).safety, SAFETY_BLOCK);
    });
  });

  test("createServer({ enableSend: true }) passes its frozen manifest and tells the truth in the safety block", async () => {
    assert.doesNotThrow(() => createServer({ enableSend: true }));
    delete process.env.RADMAIL_SEND_API_KEY;
    const r = (await sendEmailTool(ARGS)) as { safety: Record<string, unknown> };
    assert.deepEqual(r.safety, SAFETY_BLOCK_SEND_ENABLED);
    assert.equal("neverAutoSends" in r.safety, false, "a send-enabled server must not claim it never sends");
  });
});

describe("attachments", () => {
  let base = "";
  let dir = ""; // the attachment root
  let env: NodeJS.ProcessEnv = {};
  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), "radmail-mcp-attach-"));
    dir = join(base, "root");
    mkdirSync(dir);
    env = { RADMAIL_ATTACHMENT_ROOTS: dir };
  });
  afterEach(() => {
    __setAttachmentRaceHookForTests(null);
    rmSync(base, { recursive: true, force: true });
  });
  const file = (name: string, content: string | Buffer, under = dir) => {
    const p = join(under, name);
    writeFileSync(p, content);
    return p;
  };
  const load = (reqs: Array<{ path: string; filename?: string; contentType?: string }>) => loadAttachments(reqs, env);
  const err = (r: ReturnType<typeof loadAttachments>) => (r.ok ? "ok" : r.error);
  const schema = z.object(SEND_TOOL_DEF.inputSchema);

  test("schema: accepts path-only and path+filename+contentType items, and no attachments at all", () => {
    assert.equal(schema.safeParse(ARGS).success, true);
    assert.equal(schema.safeParse({ ...ARGS, attachments: [{ path: "/tmp/a.pdf" }] }).success, true);
    assert.equal(
      schema.safeParse({ ...ARGS, attachments: [{ path: "/tmp/a.bin", filename: "Invoice.pdf", contentType: "application/pdf" }] }).success,
      true,
    );
  });

  test("schema: refuses an item with no path, an empty path, and more than the API's count", () => {
    assert.equal(schema.safeParse({ ...ARGS, attachments: [{ filename: "a.pdf" }] }).success, false);
    assert.equal(schema.safeParse({ ...ARGS, attachments: [{ path: "" }] }).success, false);
    const many = Array.from({ length: ATTACHMENT_MAX_COUNT + 1 }, (_, i) => ({ path: `/tmp/${i}.txt` }));
    assert.equal(schema.safeParse({ ...ARGS, attachments: many }).success, false);
    // 🎯 CONTROL: exactly the limit passes.
    assert.equal(schema.safeParse({ ...ARGS, attachments: many.slice(0, ATTACHMENT_MAX_COUNT) }).success, true);
  });

  test("limits match the v1 send API (10 files, 3 MiB decoded)", () => {
    assert.equal(ATTACHMENT_MAX_COUNT, 10);
    assert.equal(ATTACHMENT_TOTAL_MAX_BYTES, 3 * 1024 * 1024);
    // The server counts floor(base64Len*3/4): padding included.
    for (const n of [1, 2, 3, 4, 5, 1000, 3 * 1024 * 1024]) {
      const b64 = Buffer.alloc(n).toString("base64");
      assert.equal(serverCountedBytes(n), Math.floor((b64.length * 3) / 4), `n=${n}`);
    }
  });

  test("contentType is inferred from the extension", () => {
    assert.equal(contentTypeFor("a.pdf"), "application/pdf");
    assert.equal(contentTypeFor("A.PNG"), "image/png");
    assert.equal(contentTypeFor("a.jpg"), "image/jpeg");
    assert.equal(contentTypeFor("a.jpeg"), "image/jpeg");
    assert.equal(contentTypeFor("a.csv"), "text/csv");
    assert.equal(contentTypeFor("a.txt"), "text/plain");
    assert.equal(contentTypeFor("a.docx"), "application/vnd.openxmlformats-officedocument.wordprocessingml.document");
    assert.equal(contentTypeFor("a.xlsx"), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    assert.equal(contentTypeFor("noext"), "application/octet-stream");
    assert.equal(contentTypeFor("a.weird"), "application/octet-stream");
  });

  test("roots: no RADMAIL_ATTACHMENT_ROOTS → every attachment refused; inside a root → ok", () => {
    const p = file("ok.txt", "hi");
    assert.equal(err(loadAttachments([{ path: p }], {})), "attachments_not_enabled");
    assert.equal(err(loadAttachments([{ path: p }], { RADMAIL_ATTACHMENT_ROOTS: "" })), "attachments_not_enabled");
    assert.equal(err(loadAttachments([{ path: p }], { RADMAIL_ATTACHMENT_ROOTS: "relative/dir" })), "attachments_not_enabled");
    assert.equal(err(loadAttachments([{ path: p }], { RADMAIL_ATTACHMENT_ROOTS: join(base, "missing") })), "attachments_not_enabled");
    // 🎯 CONTROL: the same file under the configured root loads, and several roots work.
    assert.equal(err(load([{ path: p }])), "ok");
    const other = join(base, "other");
    mkdirSync(other);
    const q = file("q.txt", "q", other);
    assert.equal(err(loadAttachments([{ path: q }], { RADMAIL_ATTACHMENT_ROOTS: `${dir}:${other}` })), "ok");
    assert.equal(err(load([{ path: q }])), "attachment_outside_roots");
  });

  test("roots: a file outside every root is refused", () => {
    const outside = file("secret.txt", "s", base);
    assert.equal(err(load([{ path: outside }])), "attachment_outside_roots");
  });

  test("roots: a symlink inside the root pointing OUT of it is refused", () => {
    const secret = file("id_rsa", "PRIVATE KEY", base);
    const link = join(dir, "innocent.pdf");
    symlinkSync(secret, link);
    assert.equal(err(load([{ path: link }])), "attachment_outside_roots");
    // A symlinked directory inside the root pointing out is refused too.
    symlinkSync(base, join(dir, "up"));
    assert.equal(err(load([{ path: join(dir, "up", "id_rsa") }])), "attachment_outside_roots");
    // 🎯 CONTROL: a symlink that stays inside the root is fine.
    const real = file("real.txt", "r");
    symlinkSync(real, join(dir, "alias.txt"));
    assert.equal(err(load([{ path: join(dir, "alias.txt") }])), "ok");
  });

  test("roots: the prefix trick (/x/root-evil for root /x/root) is refused", () => {
    const evil = join(base, "root-evil");
    mkdirSync(evil);
    const p = file("a.txt", "a", evil);
    assert.equal(err(load([{ path: p }])), "attachment_outside_roots");
    assert.equal(isInside("/foo/bar-evil/x", "/foo/bar"), false);
    assert.equal(isInside("/foo/bar/x", "/foo/bar"), true);
    assert.equal(isInside("/foo/bar/x", "/foo/bar/"), true);
    assert.equal(isInside("/x", "/"), true);
  });

  test("dot segments: a hidden file or folder, '.' or '..' is refused, before and after realpath", () => {
    mkdirSync(join(dir, ".ssh"));
    const hidden = file("id_rsa", "k", join(dir, ".ssh"));
    assert.equal(err(load([{ path: hidden }])), "attachment_hidden_path");
    assert.equal(err(load([{ path: file(".env", "SECRET=1") }])), "attachment_hidden_path");
    const ok = file("ok.txt", "ok");
    assert.equal(err(load([{ path: `${dir}/./ok.txt` }])), "attachment_hidden_path");
    assert.equal(err(load([{ path: `${dir}/sub/../ok.txt` }])), "attachment_hidden_path");
    // After realpath: an innocent name that resolves to a hidden file inside the root.
    symlinkSync(join(dir, ".env"), join(dir, "notes.txt"));
    assert.equal(err(load([{ path: join(dir, "notes.txt") }])), "attachment_hidden_path");
    // A ROOT under a hidden folder is not trusted either: the whole path counts.
    const dottedRoot = join(base, ".outbox");
    mkdirSync(dottedRoot);
    const inDotted = file("report.pdf", "%PDF", dottedRoot);
    assert.equal(err(loadAttachments([{ path: inDotted }], { RADMAIL_ATTACHMENT_ROOTS: dottedRoot })), "attachment_hidden_path");
    // 🎯 CONTROL: the same kind of file under a plain root loads.
    assert.equal(err(load([{ path: ok }])), "ok");
  });

  test("roots: RADMAIL_ATTACHMENT_ROOTS unset (key absent) means no attachments at all", () => {
    const p = file("ok.txt", "hi");
    const r = loadAttachments([{ path: p }], { HOME: base });
    assert.equal(err(r), "attachments_not_enabled");
    assert.match(!r.ok ? r.detail : "", /Nothing was sent/);
    // 🎯 CONTROL: the same file with the root set loads.
    assert.equal(err(load([{ path: p }])), "ok");
  });

  test("secret locations inside a root are refused: dot folders, Library/Keychains, .env*, *.pem, *.key", () => {
    for (const d of [".ssh", ".aws", ".claude", ".config"]) {
      mkdirSync(join(dir, d));
      assert.equal(err(load([{ path: file("credentials.txt", "k", join(dir, d)) }])), "attachment_hidden_path", d);
    }
    for (const n of [".env", ".env.local", ".env.production"]) {
      assert.equal(err(load([{ path: file(n, "SECRET=1") }])), "attachment_hidden_path", n);
    }
    mkdirSync(join(dir, "Library", "Keychains"), { recursive: true });
    const kc = file("login.txt", "k", join(dir, "Library", "Keychains"));
    assert.equal(err(load([{ path: kc }])), "attachment_secret_path");
    mkdirSync(join(dir, "Library", "Application Support", "Claude"), { recursive: true });
    const cfg = file("config.txt", "k", join(dir, "Library", "Application Support", "Claude"));
    assert.equal(err(load([{ path: cfg }])), "attachment_secret_path");
    for (const n of ["server.pem", "id.key", "cert.P12", "bundle.pfx", "SERVER.PEM"]) {
      assert.equal(err(load([{ path: file(n, "-----BEGIN PRIVATE KEY-----") }])), "attachment_secret_path", n);
    }
    // A root that IS a secret location is refused outright.
    assert.equal(
      err(loadAttachments([{ path: kc }], { RADMAIL_ATTACHMENT_ROOTS: join(dir, "Library", "Keychains") })),
      "attachment_root_too_broad",
    );
    // Case-folded: "library/keychains" is the same folder to the deny check.
    assert.equal(secretLocation(join(base, "library", "keychains", "login.keychain-db")), "Library/Keychains");
    assert.equal(secretLocation(join(base, "Outbox", "keynote-notes.pdf")), null);
    // 🎯 CONTROL: ordinary names that merely contain these words load.
    mkdirSync(join(dir, "Library", "Reports"), { recursive: true });
    assert.equal(err(load([{ path: file("keychains-guide.pdf", "%PDF", join(dir, "Library", "Reports")) }])), "ok");
    assert.equal(err(load([{ path: file("env-notes.txt", "n") }])), "ok");
    assert.equal(err(load([{ path: file("key-dates.txt", "n") }])), "ok");
  });

  test("symlink escape: a link inside the root to an ssh key or Keychains outside it is refused", () => {
    mkdirSync(join(base, ".ssh"));
    const key = file("id_ed25519", "PRIVATE KEY", join(base, ".ssh"));
    symlinkSync(key, join(dir, "invoice.pdf"));
    assert.equal(err(load([{ path: join(dir, "invoice.pdf") }])), "attachment_outside_roots");
    // Even when a root sits beside the secret, so the link stays "inside a root".
    symlinkSync(join(base, ".ssh"), join(dir, "keys"));
    assert.equal(
      err(loadAttachments([{ path: join(dir, "keys", "id_ed25519") }], { RADMAIL_ATTACHMENT_ROOTS: `${dir}:${base}` })),
      "attachment_hidden_path",
    );
    mkdirSync(join(base, "Library", "Keychains"), { recursive: true });
    const kc = file("login.txt", "k", join(base, "Library", "Keychains"));
    symlinkSync(kc, join(dir, "notes.txt"));
    assert.equal(
      err(loadAttachments([{ path: join(dir, "notes.txt") }], { RADMAIL_ATTACHMENT_ROOTS: `${dir}:${base}` })),
      "attachment_secret_path",
    );
  });

  test("🛑 case-insensitive volume: a lower-case spelling of the home directory is still the home directory", (t) => {
    const savedHome = process.env.HOME;
    const home = join(base, "Users", "Me");
    mkdirSync(home, { recursive: true });
    const lower = home.toLowerCase();
    if (lower === home || !existsSync(lower)) {
      t.skip("this volume is case-sensitive; the bypass cannot happen here");
      return;
    }
    mkdirSync(join(home, "Library", "Keychains"), { recursive: true });
    const kc = file("login.txt", "k", join(home, "Library", "Keychains"));
    const p = file("ok.txt", "hi");
    try {
      process.env.HOME = home;
      for (const root of [lower, join(base, "users").toLowerCase(), home.toUpperCase()]) {
        const r = loadAttachments([{ path: p }], { RADMAIL_ATTACHMENT_ROOTS: root });
        assert.equal(err(r), "attachment_root_too_broad", `root=${root}`);
      }
      // The keychain under the lower-cased home is unreachable whatever spelling is used.
      assert.equal(
        err(loadAttachments([{ path: kc.toLowerCase() }], { RADMAIL_ATTACHMENT_ROOTS: join(home, "Library").toLowerCase() })),
        "attachment_secret_path",
      );
      // 🎯 CONTROL: a lower-cased spelling of a folder INSIDE home is still a fine root.
      const outbox = join(home, "Outbox");
      mkdirSync(outbox);
      const q = file("q.txt", "q", outbox);
      assert.equal(err(loadAttachments([{ path: q.toLowerCase() }], { RADMAIL_ATTACHMENT_ROOTS: outbox.toLowerCase() })), "ok");
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }
  });

  test("filename override may not be hidden or carry a slash", () => {
    const p = file("a.txt", "a");
    assert.equal(err(load([{ path: p, filename: ".bashrc" }])), "attachment_bad_filename");
    assert.equal(err(load([{ path: p, filename: "x/y.pdf" }])), "attachment_bad_filename");
    assert.equal(err(load([{ path: p, filename: "Invoice.pdf" }])), "ok");
  });

  test("hardening: a parent folder swapped for a symlink between realpath and open is refused (attachment_changed)", () => {
    const sub = join(dir, "sub");
    mkdirSync(sub);
    const p = file("report.txt", "inside", sub);
    const outside = join(base, "outside");
    mkdirSync(outside);
    file("report.txt", "SECRET", outside);
    __setAttachmentRaceHookForTests((stage) => {
      if (stage !== "before-open") return;
      renameSync(sub, join(dir, "sub-moved"));
      symlinkSync(outside, sub); // O_NOFOLLOW does not stop a symlinked PARENT
    });
    const r = load([{ path: p }]);
    assert.equal(err(r), "attachment_changed");
    // 🎯 CONTROL: with no swap the same file loads.
    __setAttachmentRaceHookForTests(null);
    rmSync(sub);
    renameSync(join(dir, "sub-moved"), sub);
    assert.equal(err(load([{ path: p }])), "ok");
  });

  test("hardening: the file swapped right after open (same path, new inode) is refused (attachment_changed)", () => {
    const p = file("report.txt", "first");
    __setAttachmentRaceHookForTests((stage, real) => {
      if (stage !== "after-open") return;
      renameSync(real, join(dir, "old-report.txt"));
      writeFileSync(real, "second");
    });
    assert.equal(err(load([{ path: p }])), "attachment_changed");
    // 🎯 CONTROL: a hook that changes nothing lets it through.
    __setAttachmentRaceHookForTests(() => {});
    assert.equal(err(load([{ path: p }])), "ok");
  });

  test("hardening: a root that is '/', the home directory, or an ancestor of home is refused (attachment_root_too_broad)", () => {
    const savedHome = process.env.HOME;
    const home = join(base, "users", "me");
    mkdirSync(home, { recursive: true });
    const p = file("ok.txt", "hi");
    try {
      process.env.HOME = home;
      for (const root of ["/", home, join(base, "users"), base]) {
        const r = loadAttachments([{ path: p }], { RADMAIL_ATTACHMENT_ROOTS: root });
        assert.equal(err(r), "attachment_root_too_broad", `root=${root}`);
        assert.match(!r.ok ? r.detail : "", /filesystem root|home directory/);
      }
      // A too-broad root refuses even alongside a good one.
      assert.equal(err(loadAttachments([{ path: p }], { RADMAIL_ATTACHMENT_ROOTS: `${dir}:${home}` })), "attachment_root_too_broad");
      // 🎯 CONTROL: a folder INSIDE home, and a sibling of it, are fine roots.
      const outbox = join(home, "Outbox");
      mkdirSync(outbox);
      const q = file("q.txt", "q", outbox);
      assert.equal(err(loadAttachments([{ path: q }], { RADMAIL_ATTACHMENT_ROOTS: outbox })), "ok");
      assert.equal(err(load([{ path: p }])), "ok");
    } finally {
      if (savedHome === undefined) delete process.env.HOME;
      else process.env.HOME = savedHome;
    }
  });

  test("hardening: a hard-linked file (nlink > 1) is refused (attachment_hard_linked)", () => {
    const secret = file("id_rsa", "PRIVATE KEY", base); // outside the root
    const alias = join(dir, "notes.txt");
    linkSync(secret, alias);
    assert.equal(err(load([{ path: alias }])), "attachment_hard_linked");
    // 🎯 CONTROL: once the other link is gone, the same file (nlink 1) loads.
    rmSync(secret);
    assert.equal(err(load([{ path: alias }])), "ok");
  });

  test("hardening: a filename (given or derived) with a bidi or control character is refused", () => {
    const p = file("a.txt", "a");
    for (const bad of ["invoice\u202Efdp.exe", "x\u202Ay.pdf", "x\u2066y.pdf", "x\u2069y.pdf", "a\u0007b.pdf", "a\nb.pdf", "a\u007Fb.pdf", "a\u0085b.pdf", "a\u009Fb.pdf"]) {
      const r = load([{ path: p, filename: bad }]);
      assert.equal(err(r), "attachment_bad_filename", JSON.stringify(bad));
      assert.doesNotMatch(!r.ok ? r.detail : "", /[\u202a-\u202e\u2066-\u2069]/, "the error does not echo the raw bidi char");
    }
    // Derived from the file on disk.
    const derived = file("report\u202Efdp.exe", "x");
    assert.equal(err(load([{ path: derived }])), "attachment_bad_filename");
    // 🎯 CONTROL: ordinary non-ASCII names pass (accents, CJK, an em dash).
    assert.equal(err(load([{ path: p, filename: "Café — 請求書.pdf" }])), "ok");
    assert.equal(err(load([{ path: file("Résumé.pdf", "r") }])), "ok");
  });

  test("path refusals: relative, missing, directory, empty", () => {
    assert.equal(err(load([{ path: "docs/a.pdf" }])), "attachment_path_not_absolute");
    assert.equal(err(load([{ path: join(dir, "nope.pdf") }])), "attachment_not_found");
    mkdirSync(join(dir, "sub"));
    assert.equal(err(load([{ path: join(dir, "sub") }])), "attachment_is_directory");
    assert.equal(err(load([{ path: file("empty.txt", "") }])), "attachment_empty");
    // 🎯 CONTROL: a real absolute file loads.
    assert.equal(err(load([{ path: file("ok.txt", "hi") }])), "ok");
  });

  test("not a regular file: a device (/dev/zero) is refused without reading it", () => {
    const r = loadAttachments([{ path: "/dev/zero" }], { RADMAIL_ATTACHMENT_ROOTS: "/dev" });
    assert.equal(err(r), "attachment_not_a_file");
  });

  test("not a regular file: a FIFO is refused without blocking", (t) => {
    const fifo = join(dir, "pipe");
    try {
      execFileSync("mkfifo", [fifo], { stdio: "ignore" });
    } catch {
      t.skip("mkfifo unavailable");
      return;
    }
    assert.equal(err(load([{ path: fifo }])), "attachment_not_a_file");
  });

  test("read cap: at most cap + 1 bytes are read from a handle, whatever its size", () => {
    const big = file("big.bin", Buffer.alloc(100_000, 7));
    const fd = openSync(big, "r");
    try {
      assert.equal(readCapped(fd, 10).length, 11);
    } finally {
      closeSync(fd);
    }
    const small = file("small.bin", Buffer.alloc(5, 1));
    const fd2 = openSync(small, "r");
    try {
      assert.equal(readCapped(fd2, 10).length, 5, "a short file reads whole");
    } finally {
      closeSync(fd2);
    }
  });

  test("size limit: a total over 3 MiB is refused; exactly at the limit passes", () => {
    const half = Math.floor(ATTACHMENT_TOTAL_MAX_BYTES / 2); // divisible by 3, so no padding slack
    const a = file("a.bin", Buffer.alloc(half));
    const b = file("b.bin", Buffer.alloc(half));
    const c = file("c.bin", Buffer.alloc(1));
    const atLimit = load([{ path: a }, { path: b }]);
    assert.equal(atLimit.ok, true);
    assert.equal(atLimit.ok && atLimit.totalBytes, ATTACHMENT_TOTAL_MAX_BYTES);
    const over = load([{ path: a }, { path: b }, { path: c }]);
    assert.equal(err(over), "attachments_too_large");
    assert.match(!over.ok ? over.detail : "", /Nothing was sent/);
    assert.equal(err(load([{ path: file("huge.bin", Buffer.alloc(ATTACHMENT_TOTAL_MAX_BYTES + 1)) }])), "attachments_too_large");
  });

  test("count limit: 11 files are refused before any is read", () => {
    const paths = Array.from({ length: ATTACHMENT_MAX_COUNT + 1 }, (_, i) => ({ path: file(`${i}.txt`, "x") }));
    assert.equal(err(load(paths)), "too_many_attachments");
    assert.equal(err(load(paths.slice(0, ATTACHMENT_MAX_COUNT))), "ok");
  });

  test("a refused attachment sends NOTHING (no request is made)", async () => {
    serve(() => json({ ok: true, status: "sent", requestId: REQ }, 201));
    const p = file("ok.txt", "hi");
    // No roots configured in the process env → refused, nothing sent.
    const r0 = (await sendEmailTool({ ...ARGS, attachments: [{ path: p }] })) as Record<string, unknown>;
    assert.equal(r0.outcome, "refused");
    assert.equal(r0.error, "attachments_not_enabled");
    process.env.RADMAIL_ATTACHMENT_ROOTS = dir;
    const r = (await sendEmailTool({ ...ARGS, attachments: [{ path: "relative.pdf" }] })) as Record<string, unknown>;
    assert.equal(r.error, "attachment_path_not_absolute");
    const big = file("big.bin", Buffer.alloc(ATTACHMENT_TOTAL_MAX_BYTES + 1));
    const r2 = (await sendEmailTool({ ...ARGS, attachments: [{ path: big }] })) as Record<string, unknown>;
    assert.equal(r2.error, "attachments_too_large");
    assert.equal(calls.length, 0, "no request when an attachment is refused");
  });

  test("payload: attachments go to the API as { filename, contentType, contentBase64 }", async () => {
    process.env.RADMAIL_ATTACHMENT_ROOTS = dir;
    serve(() => json({ ok: true, status: "sent", requestId: REQ, sendId: "s_1" }, 201));
    const pdfBytes = Buffer.from("%PDF-1.4 fake pdf bytes \x00\x01\xff");
    const pdf = file("Invoice March.pdf", pdfBytes);
    const csv = file("data.bin", "a,b\n1,2\n");
    const r = (await sendEmailTool({
      ...ARGS,
      attachments: [{ path: pdf }, { path: csv, filename: "report.csv" }, { path: csv, filename: "x.dat", contentType: "text/x-custom" }],
    })) as Record<string, unknown>;
    assert.equal(r.outcome, "sent");
    assert.equal(calls.length, 1);
    const body = JSON.parse(calls[0].body);
    assert.deepEqual(body.attachments, [
      { filename: "Invoice March.pdf", contentType: "application/pdf", contentBase64: pdfBytes.toString("base64") },
      { filename: "report.csv", contentType: "text/csv", contentBase64: Buffer.from("a,b\n1,2\n").toString("base64") },
      { filename: "x.dat", contentType: "text/x-custom", contentBase64: Buffer.from("a,b\n1,2\n").toString("base64") },
    ]);
    // Round-trip: the bytes decode back exactly.
    assert.deepEqual(Buffer.from(body.attachments[0].contentBase64, "base64"), pdfBytes);
    // The API's own base64 check passes.
    for (const a of body.attachments) assert.match(a.contentBase64, /^[A-Za-z0-9+/=\s]+$/);
    // The response names the real source file, size and type — never the contents.
    const described = r.attachments as Array<Record<string, unknown>>;
    assert.deepEqual(described[0], {
      filename: "Invoice March.pdf",
      sourcePath: realpathSync(pdf),
      contentType: "application/pdf",
      sizeBytes: pdfBytes.length,
    });
    assert.equal(described[1].sourcePath, realpathSync(csv), "a renamed file still shows its real source");
    assert.equal(JSON.stringify(r).includes(pdfBytes.toString("base64")), false, "contents never echoed back");
  });

  test("no attachments → the payload carries no attachments key (unchanged wire)", async () => {
    serve(() => json({ ok: true, status: "sent", requestId: REQ }, 201));
    await sendEmailTool(ARGS);
    assert.equal("attachments" in JSON.parse(calls[0].body), false);
    await sendEmailTool({ ...ARGS, attachments: [] });
    assert.equal("attachments" in JSON.parse(calls[1].body), false);
  });

  test("the description tells the truth: no hold claim, and says how attachments are turned on", () => {
    assert.doesNotMatch(SEND_TOOL_DEF.description, /usually makes it HOLD/i);
    assert.match(SEND_TOOL_DEF.description, /does NOT by itself hold the send/);
    assert.match(SEND_TOOL_DEF.description, /RADMAIL_ATTACHMENT_ROOTS/);
  });
});
