/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/tests/id.spec.ts, for UUIDv7s.
 */

import { createId } from "../src/id.ts";

const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("createId", () => {
	it("makes UUIDv7s, whose first 48 bits are the time, as a session's id must be", () => {
		const before = Date.now();
		const id = createId();
		const after = Date.now();
		expect(id).toMatch(UUID_V7);
		const at = Number.parseInt(id.replace(/-/g, "").slice(0, 12), 16);
		expect(at).toBeGreaterThanOrEqual(before);
		expect(at).toBeLessThanOrEqual(after);
		expect(createId()).not.toBe(id);
	});

	// The server orders a cookieless event against an identify of the same millisecond by them.
	it("makes a millisecond's ids in the order it made them, as posthog-js does", () => {
		const at = Date.now() - 60_000;
		const clock = vi.spyOn(Date, "now").mockReturnValue(at);
		try {
			const ids = Array.from({ length: 2_000 }, () => createId());
			expect(new Set(ids).size).toBe(ids.length);
			expect([...ids].sort()).toEqual(ids);
			for (const id of ids) {
				expect(id).toMatch(UUID_V7);
				expect(Number.parseInt(id.replace(/-/g, "").slice(0, 12), 16)).toBe(at);
			}
		} finally {
			clock.mockRestore();
		}
	});

	it("keeps its order through a clock that steps back up to 10 s, and follows one further", () => {
		const at = Date.now() - 120_000;
		const timeOf = (id: string) => Number.parseInt(id.replace(/-/g, "").slice(0, 12), 16);
		const clock = vi.spyOn(Date, "now").mockReturnValue(at);
		try {
			const first = createId();
			clock.mockReturnValue(at - 5_000);
			const back = createId();
			expect(back > first).toBe(true);
			expect(timeOf(back)).toBe(at);
			clock.mockReturnValue(at - 20_000);
			expect(timeOf(createId())).toBe(at - 20_000);
			clock.mockReturnValue(at + 1);
			const on = createId();
			expect(timeOf(on)).toBe(at + 1);
		} finally {
			clock.mockRestore();
		}
	});

	it("returns a UUIDv7 when browser randomness throws", () => {
		const cryptoDescriptor = Object.getOwnPropertyDescriptor(globalThis, "crypto");
		const random = vi.spyOn(Math, "random").mockImplementation(() => {
			throw new Error("randomness unavailable");
		});
		Object.defineProperty(globalThis, "crypto", {
			configurable: true,
			value: {
				randomUUID() {
					throw new Error("randomUUID unavailable");
				},
				getRandomValues() {
					throw new Error("getRandomValues unavailable");
				},
			},
		});

		try {
			const first = createId();
			const second = createId();
			expect(first).toMatch(UUID_V7);
			expect(second).toMatch(UUID_V7);
			expect(second).not.toBe(first);
		} finally {
			random.mockRestore();
			if (cryptoDescriptor) {
				Object.defineProperty(globalThis, "crypto", cryptoDescriptor);
			} else {
				delete (globalThis as { crypto?: Crypto }).crypto;
			}
		}
	});
});
