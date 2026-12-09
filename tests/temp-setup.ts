// SPDX-License-Identifier: BUSL-1.1
// The run's own temp folder (vitest.config.ts makes it): removed when the run ends, kept with RUNG_KEEP_TEMP=1.
import { rm } from "node:fs/promises";

export default function setup() {
  return async () => {
    const dir = process.env.RUNG_TEST_TEMP;
    if (dir && !process.env.RUNG_KEEP_TEMP) await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => undefined);
  };
}
