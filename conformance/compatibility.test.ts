/**
 * COMPATIBILITY.md promises what the recordings show, so its tables must be the
 * recordings'. A new or re-made recording fails this until `pnpm
 * compatibility` rewrites them.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadRecordings, ROOT, SECTIONS, sectionOf } from "./compatibility.ts";

describe("the compatibility tables", () => {
	const recordings = loadRecordings();

	it.each(SECTIONS.map((section) => [section.file, section.marker, section.render] as const))(
		"%s's %s table is the recordings'",
		(file, marker, render) => {
			const written = sectionOf(readFileSync(join(ROOT, file), "utf8"), marker);
			expect(written, `run pnpm compatibility to rewrite ${file}`).toBe(render(recordings));
		},
	);
});
