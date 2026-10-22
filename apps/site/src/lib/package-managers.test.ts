import { describe, expect, it } from "vitest";

import {
	addDevCommand,
	DEFAULT_MANAGER,
	isPackageManagerId,
	PACKAGE_MANAGERS,
} from "./package-managers.ts";

describe("adding a package in each manager", () => {
	it("adds it as a dev dependency, in each one's own words", () => {
		expect(PACKAGE_MANAGERS.map((manager) => addDevCommand(manager.id, "@plovent/vite"))).toEqual([
			"pnpm add -D @plovent/vite",
			"bun add -d @plovent/vite",
			"npm install -D @plovent/vite",
			"yarn add -D @plovent/vite",
			"nub add -D @plovent/vite",
		]);
	});

	it("starts on pnpm, the one the docs and skills use, and listed first", () => {
		expect(DEFAULT_MANAGER).toBe("pnpm");
		expect(PACKAGE_MANAGERS[0]?.id).toBe(DEFAULT_MANAGER);
	});

	it("takes back only a manager it lists from storage", () => {
		expect(isPackageManagerId("npm")).toBe(true);
		for (const other of ["deno", "", null, undefined, 1])
			expect(isPackageManagerId(other)).toBe(false);
	});
});
