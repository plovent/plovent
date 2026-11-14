/*
 * Plovent's skills in a package while it is packed, for TanStack Intent:
 * `copy` in its `prepack`, `remove` in its `postpack`, run in the package's
 * directory. An agent in a site that installs the package finds them there
 * (`intent list`, `intent load @plovent/vite#installing-plovent`), at the
 * package's version, without connecting to a deployment.
 *
 * Each is written from the catalog a deployment serves over MCP
 * (`packages/skills`, built from `packages/skills/skills/`), so the two never
 * differ but in the frontmatter, which gains Intent's `metadata.type`,
 * `metadata.library` and `metadata.library_version`: the package's name and
 * version. The copies are gitignored, so a pack that stops halfway leaves
 * nothing to commit.
 *
 * `check`, from the repository's root, writes every package's skills, holds
 * them to `intent validate` (frontmatter, links, the examples compiling, 500
 * lines a skill) and removes them again.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { ShippedSkill } from "../packages/skills/src/catalog.ts";
import { SHIPPED } from "../packages/skills/src/catalog.generated.ts";

const repository = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/**
 * Which skills each package ships: those a site's own agent needs, where it
 * has the package. Asking a deployment's data, SQL, views and endpoints is
 * for an agent connected to it, which the deployment serves them to.
 */
export const SHIPS: Readonly<Record<string, readonly string[]>> = {
	"@plovent/vite": ["installing-plovent", "running-measured-changes", "capturing-brand"],
	"@plovent/astro": ["installing-plovent", "running-measured-changes", "capturing-brand"],
};

const DIRECTORY = "skills";

/** A scalar or a map of them, as YAML reads JSON's strings, numbers and booleans. */
function yamlOf(value: unknown, indent: string): string {
	if (value !== null && typeof value === "object" && !Array.isArray(value)) {
		return Object.entries(value)
			.map(([key, inner]) =>
				inner !== null && typeof inner === "object" && !Array.isArray(inner)
					? `\n${indent}${JSON.stringify(key)}:${yamlOf(inner, `${indent}  `)}`
					: `\n${indent}${JSON.stringify(key)}: ${JSON.stringify(inner)}`,
			)
			.join("");
	}
	return ` ${JSON.stringify(value)}`;
}

/** A skill's SKILL.md as the package ships it: its frontmatter naming the package. */
export function skillMd(skill: ShippedSkill, library: { name: string; version: string }): string {
	const frontmatter = {
		...skill.frontmatter,
		metadata: {
			...skill.frontmatter.metadata,
			type: "core",
			library: library.name,
			library_version: library.version,
		},
	};
	const head = Object.entries(frontmatter)
		.filter(([, value]) => value !== undefined)
		.map(([key, value]) => `${key}:${yamlOf(value, "  ")}`)
		.join("\n");
	return `---\n${head}\n---\n\n${skill.body}`;
}

/** Writes a package's skills into its `skills/`, from scratch. */
export function copy(packageDir: string) {
	const manifest = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8")) as {
		name: string;
		version: string;
	};
	const names = SHIPS[manifest.name];
	if (!names) throw new Error(`package-skills: ${manifest.name} ships no skills (SHIPS)`);
	const target = path.join(packageDir, DIRECTORY);
	rmSync(target, { recursive: true, force: true });
	for (const name of names) {
		const skill = SHIPPED.find((each) => each.name === name);
		if (!skill) throw new Error(`package-skills: no skill ${name} in packages/skills`);
		const dir = path.join(target, name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(path.join(dir, "SKILL.md"), skillMd(skill, manifest));
		for (const file of skill.files) {
			mkdirSync(path.dirname(path.join(dir, file.path)), { recursive: true });
			writeFileSync(path.join(dir, file.path), file.content);
		}
	}
}

export const remove = (packageDir: string) =>
	rmSync(path.join(packageDir, DIRECTORY), { recursive: true, force: true });

/** Every shipping package's directory, from its name. */
const packageDirs = () =>
	Object.keys(SHIPS).map((name) =>
		path.join(repository, "packages", name.replace("@plovent/", "")),
	);

if (import.meta.url === `file://${process.argv[1]}`) {
	const action = process.argv[2];
	if (action === "copy") copy(process.cwd());
	else if (action === "remove") remove(process.cwd());
	else if (action === "check") {
		let failed = false;
		for (const dir of packageDirs()) {
			copy(dir);
			try {
				const result = spawnSync(
					"pnpm",
					["exec", "intent", "validate", path.relative(repository, path.join(dir, DIRECTORY))],
					{ cwd: repository, stdio: "inherit" },
				);
				if (result.status !== 0) failed = true;
			} finally {
				remove(dir);
			}
		}
		if (failed) process.exit(1);
	} else
		throw new Error(
			`package-skills: say "copy", "remove" or "check", not ${JSON.stringify(action)}`,
		);
}
