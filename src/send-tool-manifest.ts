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
      "sha256": "ca5f9c2fb71aadf0f3f1a7745597af81d717baea32f3a4ddebdf52fc9010597f"
    }
  ],
  "manifestSha256": "1a0f3c77e8208c2af1897a53ff80e14dbc90e3f3cd1ba1a6d19ad3aaf21fec00"
};
