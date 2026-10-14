/**
 * The VM's time limit in a Worker, whose clock stands still while code runs:
 * PostHog's timeout, which reads `Date.now()`, never fires there, so the
 * operations a timeout allows bound a run instead, with PostHog's message.
 */

import { describe, expect, it, vi } from "vitest";
import { HOG_EXTERNAL } from "./host.ts";
import { OPS_PER_TIMEOUT_MS } from "./vm/constants.ts";
import { exec } from "./vm/execute.ts";
import { Operation as op } from "./vm/operation.ts";

// `while (true) {}`: a jump back to itself, for ever.
const FOREVER = ["_H", 1, op.TRUE, op.JUMP_IF_FALSE, 2, op.JUMP, -5];

describe("the time limit, with a clock that does not move", () => {
	it("stops a run past the operations its timeout allows, as PostHog's limit says", () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(1_700_000_000_000);
		try {
			const result = exec(FOREVER, { external: HOG_EXTERNAL, timeout: 550 });
			expect(result.finished).toBe(false);
			expect(String(result.error)).toMatch(
				/^HogVMException: Execution timed out after 0\.55 seconds\. Performed \d+ ops\.$/,
			);
			const ops = Number(/Performed (\d+) ops/.exec(String(result.error))?.[1]);
			expect(ops).toBeGreaterThan(550 * OPS_PER_TIMEOUT_MS);
			expect(ops).toBeLessThanOrEqual(550 * OPS_PER_TIMEOUT_MS + 32);
		} finally {
			now.mockRestore();
		}
	});
});
