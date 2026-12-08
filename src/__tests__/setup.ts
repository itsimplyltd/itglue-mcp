// Preview tokens are single-use within one process (src/token-replay.ts). Tests
// build identical previews within the same second, so each test starts clean.
import { beforeEach } from "vitest";
import { resetUsedPreviewTokens } from "../token-replay.js";

beforeEach(() => resetUsedPreviewTokens());
