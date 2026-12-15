import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isValidElement } from "react";
import { describe, expect, it } from "vitest";

import { DOCS_ICONS, docsIcon } from "./icons.tsx";

const DOCS = fileURLToPath(new URL("../../../content/docs", import.meta.url));

/** Every docs page's path under content/docs, and every folder holding a meta.json. */
function walk(dir: string): { pages: string[]; folders: string[] } {
	const pages: string[] = [];
	const folders: string[] = [];
	for (const name of readdirSync(dir)) {
		const full = path.join(dir, name);
		if (statSync(full).isDirectory()) {
			folders.push(full);
			const inner = walk(full);
			pages.push(...inner.pages);
			folders.push(...inner.folders);
		} else if (name.endsWith(".mdx")) pages.push(full);
	}
	return { pages, folders };
}

const { pages, folders } = walk(DOCS);
const iconOf = (file: string) => {
	const text = readFileSync(file, "utf8");
	const head = /^---\n([\s\S]*?)\n---/u.exec(text)?.[1] ?? "";
	return /^icon:\s*(\S+)\s*$/mu.exec(head)?.[1];
};

describe("the docs' icons", () => {
	it("are named by every page, each one the site bundles", () => {
		expect(pages.length).toBeGreaterThan(30);
		const missing = pages
			.filter((file) => {
				const icon = iconOf(file);
				return icon === undefined || !(icon in DOCS_ICONS);
			})
			.map((file) => path.relative(DOCS, file));
		expect(missing).toEqual([]);
	});

	it("are named by every folder's meta.json, each one the site bundles", () => {
		const missing = folders
			.filter((folder) => {
				const meta = JSON.parse(readFileSync(path.join(folder, "meta.json"), "utf8")) as {
					icon?: string;
				};
				return meta.icon === undefined || !(meta.icon in DOCS_ICONS);
			})
			.map((folder) => path.relative(DOCS, folder));
		expect(missing).toEqual([]);
	});

	it("draw as an inline SVG in the text's colour, and nothing for a name not bundled", () => {
		const svg = docsIcon("BellRing");
		expect(isValidElement(svg)).toBe(true);
		expect((svg as { props: { stroke: string } }).props.stroke).toBe("currentColor");
		expect(docsIcon("NotAnIcon")).toBeUndefined();
		expect(docsIcon(undefined)).toBeUndefined();
	});
});
