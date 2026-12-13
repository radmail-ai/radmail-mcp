// No tool watermark in what agents and registries read (Doug 2026-12-13).
//
// The README, SKILL.md, llms.txt, the registry files and every published tool
// description are copy: an agent reads them, and so does anyone browsing a
// registry. RadMail legitimately NAMES Claude (setup for Claude Code and Claude
// Desktop), so this refuses only CREDITS: Generated with / Built with / Powered
// by an AI, a Co-Authored-By trailer, the robot emoji, an as-an-AI disclaimer,
// lorem ipsum. Positive controls prove the scan reads real text and would fire.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { TOOL_DEFS, SEND_TOOL_DEF } from "../src/tools.js";
import { SERVER_INSTRUCTIONS } from "../src/server.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

const RULES: Array<{ re: RegExp; label: string }> = [
  { re: /generated\s+(?:with|by|using)\s+(?:\[?claude|chatgpt|openai|anthropic|an?\s+ai\b|ai\b|radmail)/i, label: "generated-with credit" },
  { re: /(?:built|made|created|written|drafted)\s+(?:with|by|using)\s+(?:\[?claude|chatgpt|openai|anthropic|an?\s+ai\b|ai\b)/i, label: "built-with credit" },
  { re: /powered\s+by\s+(?:claude|chatgpt|openai|anthropic|gpt|ai\b)/i, label: "powered-by credit" },
  { re: /co-authored-by\s*:/i, label: "Co-Authored-By trailer" },
  { re: /\u{1F916}/u, label: "robot emoji" },
  { re: /\bas an ai\b/i, label: "as-an-AI disclaimer" },
  { re: /lorem ipsum/i, label: "lorem ipsum filler" },
];

export function watermarks(text: string): string[] {
  return RULES.filter((r) => r.re.test(text)).map((r) => r.label);
}

const FILES = ["README.md", "SKILL.md", "llms.txt", "server.json", "smithery.yaml", "glama.json", "package.json", "CHANGELOG.md"];

for (const f of FILES) {
  test(`${f} carries no tool credit`, () => {
    const text = readFileSync(join(ROOT, f), "utf8");
    // A floor, not a size check: glama.json is legitimately ~100 bytes.
    assert.ok(text.length > 40, `${f} read as nearly empty: the scan would read nothing`);
    assert.deepEqual(watermarks(text), [], `${f} carries a watermark`);
  });
}

test("every published tool description and the server instructions carry no tool credit", () => {
  const defs = [...TOOL_DEFS, SEND_TOOL_DEF];
  assert.ok(defs.length >= 10, `only ${defs.length} tool defs: the surface moved`);
  for (const d of defs) assert.deepEqual(watermarks(`${d.name}\n${d.description}`), [], `tool ${d.name}`);
  assert.ok(SERVER_INSTRUCTIONS.length > 100);
  assert.deepEqual(watermarks(SERVER_INSTRUCTIONS), [], "server instructions");
});

test("CONTROL: the scan fires on each credit, and not on setup that names Claude", () => {
  assert.deepEqual(watermarks("🤖 Generated with [Claude Code](https://claude.com/claude-code)"), ["generated-with credit", "robot emoji"]);
  assert.deepEqual(watermarks("Co-Authored-By: Claude <noreply@example.com>"), ["Co-Authored-By trailer"]);
  assert.deepEqual(watermarks("Built with Claude"), ["built-with credit"]);
  assert.deepEqual(watermarks("claude mcp add radmail -- npx -y radmail-mcp (Claude Code, Claude Desktop)"), []);
  // The real README with a credit appended must fail: proves the file path reads real text.
  assert.ok(watermarks(readFileSync(join(ROOT, "README.md"), "utf8") + "\nPowered by Anthropic").length === 1);
});
