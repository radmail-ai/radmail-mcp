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
      "sha256": "faff52e74b903e20ba039fba27d36e02e70efffd1a5b87098844bc1551e51dff"
    }
  ],
  "manifestSha256": "c1d485705e173cd69bc7588665db35e99c5364c8763ea2f0303746fda8e625a8"
};
