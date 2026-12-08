import { runInNewContext } from "node:vm";

import { describe, expect, it } from "vitest";

import { THEME_BOOT, THEME_KEY, toggled } from "./theme.ts";

describe("the theme switch", () => {
	it("keeps the opposite of what is shown where the system says otherwise", () => {
		expect(toggled("light", "light")).toBe("dark");
		expect(toggled("dark", "dark")).toBe("light");
	});

	it("forgets the choice where the opposite is what the system says anyway", () => {
		expect(toggled("dark", "light")).toBeNull();
		expect(toggled("light", "dark")).toBeNull();
	});

	it("holds a choice through the system's own changes, and undoes it in one press", () => {
		// The system is light; the visitor asks for dark.
		const kept = toggled("light", "light");
		expect(kept).toBe("dark");
		// The system turns dark at dusk and light again at dawn: nothing here is asked, so the
		// choice stays. Pressed again under a light system, the page follows the system once more.
		expect(toggled(kept ?? "light", "light")).toBeNull();
	});

	it("boots from the remembered choice alone", () => {
		const root = { dataset: {} as Record<string, string> };
		const run = (kept: string | null, throws = false) => {
			root.dataset = {};
			const storage = {
				getItem: (key: string) => {
					if (throws) throw new Error("blocked");
					return key === THEME_KEY ? kept : null;
				},
			};
			// The head's own script, run as the page runs it, with only what it reads.
			runInNewContext(THEME_BOOT, { localStorage: storage, document: { documentElement: root } });
			return root.dataset.theme;
		};
		expect(run("dark")).toBe("dark");
		expect(run("light")).toBe("light");
		expect(run(null)).toBeUndefined();
		expect(run("sepia")).toBeUndefined();
		expect(run("dark", true)).toBeUndefined();
	});
});
