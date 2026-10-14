/**
 * PostHog's golden Hog programs (`common/hogvm/__tests__` at `6e7cc9f`):
 * each one's bytecode, as PostHog's compiler wrote it (`.hoge`), run by the
 * VM with this package's host, must print exactly what PostHog's VMs print
 * (`.stdout`).
 */

import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { HOG_EXTERNAL } from "./host.ts";
import { exec } from "./vm/execute.ts";

const dir = new URL("./fixtures/golden/", import.meta.url).pathname;
const programs = readdirSync(dir)
	.filter((name) => name.endsWith(".hog"))
	.map((name) => name.slice(0, -".hog".length))
	.sort();

describe("PostHog's golden programs", () => {
	it("are all here: 38", () => {
		expect(programs).toHaveLength(38);
	});

	for (const name of programs) {
		it(name, () => {
			const bytecode = JSON.parse(readFileSync(`${dir}${name}.hoge`, "utf8"));
			const expected = readFileSync(`${dir}${name}.stdout`, "utf8");
			// The standard library's `print` writes to the console, as PostHog's CLI reads it.
			const printed: string[] = [];
			const log = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
				printed.push(args.join(" "));
			});
			try {
				const result = exec(bytecode, { external: HOG_EXTERNAL });
				if (result.error) printed.push(String(result.error));
			} finally {
				log.mockRestore();
			}
			expect(printed.map((line) => `${line}\n`).join("")).toBe(expected);
		});
	}
});
