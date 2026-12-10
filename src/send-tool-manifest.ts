// GENERATED FILE — DO NOT EDIT BY HAND.
//
// Frozen manifest of the OPT-IN send_email tool and the instructions addendum
// a send-enabled server appends. Verified by createServer({ enableSend: true })
// before the tool is registered; a mismatch refuses to serve. Regenerate with
//   npm run manifest:regen   — then review + commit this file.

import type { FrozenManifest } from "./lib/manifest.js";

export const SEND_TOOL_MANIFEST: FrozenManifest = {
  "version": 1,
  "algorithm": "sha256/canonical-json/zod-to-json-schema",
  "converterVersion": "3.25.2",
  "serverInstructionsSha256": "a57a7951f9d143bbc54f922f463806202453cac7b9d74509d00393e335aafd13",
  "tools": [
    {
      "name": "send_email",
      "sha256": "a855fcaea46bd6e18a638a4e5568e1852950deb9c265b33c7332ed585c57fb5e"
    }
  ],
  "manifestSha256": "2deed0ced5e40ee91e764f45c7f1ad256af30087cf4320031dae208c2bd737f9"
};
