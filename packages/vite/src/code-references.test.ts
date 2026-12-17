/**
 * The build's code references (API.md §5.54): every literal flag key the
 * source reads, by how it reads it and where, found as the lint finds them;
 * a key that is not a literal said, never guessed; and the manifest sent to
 * the API's own handlers, which keep it and say which flags the build before
 * read that this one does not.
 */

import { handleApi, MemoryTokenStore } from "@plovent/api";
import { describe, expect, it } from "vitest";
// Borrowed by path: the plugin itself never needs the flags object.
import { MemoryFlagStore } from "../../flags/src/index.ts";
import type { Deployment } from "@plovent/cli";
import {
	buildManifest,
	environmentOf,
	scanReferences,
	siteOf,
	uploadCodeReferences,
} from "./code-references.ts";

const PAGE = `import { Experiment, getVariant, useVariant } from "@plovent/vite/react";
import { defineSlot } from "@plovent/vite/slots";
import * as z from "zod";

export const hero = defineSlot({ key: "hero", version: 1, schema: z.object({}), Default: () => null });

export const loader = (ctx: never) => getVariant(ctx, "pricing-v2");

export function Page({ name }: { name: string }) {
	const { variant } = useVariant(\`checkout\`);
	const dynamic = useVariant(name);
	return (
		<main>
			<Experiment
				flag="checkout"
				variants={{ test: <p>new</p> }}
			/>
			<Experiment flag={name} variants={{}} />
			<Experiment {...{ flag: "hidden" }} variants={{}} />
			{String(variant)}
		</main>
	);
}

export const other = (plovent: { variant(key: string): unknown }) => plovent.variant("server-side");
export const notOurs = (thing: { variant(key: string): unknown }) => thing.variant("not-a-flag");
`;

const ASTRO = `---
const { variant } = Astro.locals.plovent.variant("astro-hero");
const raw = Astro.locals.plovent.variant(name);
---
<Experiment client:load
  flag="astro-exp" />
<Experiment flag={"astro-braced"} />
<p>{variant}</p>
`;

describe("the code references a module reads", () => {
	it("finds each read by its literal key at the key's line, and a key that is not a literal as none", async () => {
		const found = await scanReferences(PAGE, "/site/src/page.tsx");
		expect(found).toEqual([
			{ key: "hero", kind: "defineSlot", line: 5 },
			{ key: "pricing-v2", kind: "getVariant", line: 7 },
			{ key: "checkout", kind: "useVariant", line: 10 },
			{ key: null, kind: "useVariant", line: 11 },
			{ key: "checkout", kind: "Experiment", line: 15 },
			{ key: null, kind: "Experiment", line: 18 },
			{ key: null, kind: "Experiment", line: 19 },
			{ key: "server-side", kind: "variant", line: 25 },
		]);
	});

	it("reads an `.astro` file by its text, frontmatter and template alike", async () => {
		expect(await scanReferences(ASTRO, "/site/src/pages/index.astro")).toEqual([
			{ key: "astro-hero", kind: "variant", line: 2 },
			{ key: null, kind: "variant", line: 3 },
			{ key: "astro-exp", kind: "Experiment", line: 6 },
			{ key: "astro-braced", kind: "Experiment", line: 7 },
		]);
	});

	it("parses nothing where no read could be, and says a module it cannot parse reads one unnamed", async () => {
		expect(await scanReferences("export const a = 1;", "/site/src/a.ts")).toEqual([]);
		expect(await scanReferences("useVariant( {{{", "/site/src/broken.ts")).toEqual([
			{ key: null, kind: "useVariant", line: 1, unparsed: true },
		]);
		expect(await scanReferences("const Experiment = 1 {{{", "/site/src/prose.ts")).toEqual([]);
	});

	it("reads a read through an alias or a namespace as the name it imports", async () => {
		const code = `import { useVariant as useFlag, Experiment as Exp, getVariant as gv } from "@plovent/vite/react";
import * as flags from "@plovent/vite/react";
import { useVariant } from "./not-ours";

export function Page() {
	useFlag("aliased");
	flags.useVariant("namespaced");
	gv(null, "server-aliased");
	return <><Exp flag="aliased-exp" /><flags.Experiment flag="namespaced-exp" /></>;
}
export const wrapped = (key: string) => useFlag(key);
`;
		expect(await scanReferences(code, "/site/src/aliases.tsx")).toEqual([
			{ key: "aliased", kind: "useVariant", line: 6 },
			{ key: "namespaced", kind: "useVariant", line: 7 },
			{ key: "server-aliased", kind: "getVariant", line: 8 },
			{ key: "aliased-exp", kind: "Experiment", line: 9 },
			{ key: "namespaced-exp", kind: "Experiment", line: 9 },
			// A wrapper reads by a key it is given: unnamed, so no flag is seen gone meanwhile.
			{ key: null, kind: "useVariant", line: 11 },
		]);
	});

	it("makes a manifest sorted by file and line, with each key that is not a literal said", async () => {
		const found = new Map([
			["/site/src/page.tsx", await scanReferences(PAGE, "/site/src/page.tsx")],
			["/site/src/a.ts", [{ key: "zeta", kind: "useVariant" as const, line: 3 }]],
		]);
		found.set("/packages/ui/src/banner.tsx", [{ key: "banner", kind: "useVariant", line: 2 }]);
		const { manifest, problems } = buildManifest({
			root: "/site",
			buildId: "build-1",
			release: { name: "site", version: "abc" },
			site: "web",
			environment: "production",
			found,
			unscanned: ["/site/src/Card.vue"],
		});
		// A workspace package outside the root, by its path from it.
		expect(manifest.references[0]).toEqual({
			key: "banner",
			kind: "useVariant",
			file: "../packages/ui/src/banner.tsx",
			line: 2,
		});
		manifest.references.shift();
		// Three keys that are not literals and a Vue module that reads one: four reads unnamed.
		expect(manifest).toMatchObject({
			site: "web",
			environment: "production",
			complete: false,
			unresolved: 4,
		});
		expect(manifest.references.map((one) => `${one.file}:${one.line}:${one.key}`)).toEqual([
			"src/a.ts:3:zeta",
			"src/page.tsx:5:hero",
			"src/page.tsx:7:pricing-v2",
			"src/page.tsx:10:checkout",
			"src/page.tsx:15:checkout",
			"src/page.tsx:25:server-side",
		]);
		expect(problems).toHaveLength(4);
		expect(problems[3]).toContain("src/Card.vue reads a flag");
		expect(problems[0]).toContain(
			"src/page.tsx:11 reads a flag (useVariant) by a key that is not a string literal",
		);
	});
});

describe("the manifest sent", () => {
	const ADMIN = "admin-secret";
	const deploymentOf = (flags: MemoryFlagStore, token = ADMIN): Deployment => {
		const tokens = new MemoryTokenStore();
		let now = Date.parse("2026-11-01T00:00:00Z");
		return {
			host: "https://plovent.test",
			token,
			fetch: (async (url: string, init: RequestInit) => {
				now += 60_000;
				return (
					(await handleApi(
						new Request(url, init),
						{ ADMIN_TOKEN: ADMIN, PROJECT_ID: "test" },
						{
							tokens,
							flags,
							now: () => now,
						},
					)) ?? new Response(null, { status: 404 })
				);
			}) as typeof fetch,
		};
	};
	const manifest = (keys: string[], environment = "production") => ({
		format: 1 as const,
		build_id: "b",
		release: null,
		site: "web",
		environment,
		complete: true,
		unresolved: 0,
		references: keys.map((key, i) => ({
			key,
			kind: "useVariant" as const,
			file: "src/a.tsx",
			line: i + 1,
		})),
	});

	it("is kept as the latest, and says the flags the build before read that this one does not", async () => {
		const flags = new MemoryFlagStore();
		const deployment = deploymentOf(flags);
		expect(await uploadCodeReferences(deployment, manifest(["a", "b", "b"]))).toEqual({
			kept: true,
			references: 3,
			flags: 2,
			extinct: [],
		});
		// A preview of a branch is compared with the production build, and not kept.
		expect(await uploadCodeReferences(deployment, manifest([], "preview"))).toEqual({
			kept: false,
			references: 0,
			flags: 0,
			extinct: ["a", "b"],
		});
		expect(await uploadCodeReferences(deployment, manifest(["b"]))).toEqual({
			kept: true,
			references: 1,
			flags: 1,
			extinct: ["a"],
		});
		const kept = await flags.codeManifests();
		expect(kept.map((one) => one.references.length)).toEqual([1, 3]);
		expect(kept[0]?.uploaded_by).toBe("admin");
	});

	it("names its environment as the CI says: production only from the production branch, never from a laptop", () => {
		expect(environmentOf({})).toBe("development");
		expect(environmentOf({ PLOVENT_ENVIRONMENT: "production" })).toBe("production");
		expect(environmentOf({}, { environment: "staging" })).toBe("staging");
		expect(environmentOf({ CI: "true", STORYBOOK: "true" })).toBe("storybook");
		expect(environmentOf({ VERCEL_ENV: "preview" })).toBe("preview");
		expect(environmentOf({ VERCEL_ENV: "production" })).toBe("production");
		expect(environmentOf({ NETLIFY: "true", CONTEXT: "deploy-preview" })).toBe("preview");
		expect(environmentOf({ NETLIFY: "true", CONTEXT: "production" })).toBe("production");
		const gitlab = { GITLAB_CI: "true", CI_DEFAULT_BRANCH: "trunk" };
		expect(environmentOf({ ...gitlab, CI_COMMIT_BRANCH: "trunk" })).toBe("production");
		expect(environmentOf({ ...gitlab, CI_COMMIT_BRANCH: "graduate-x" })).toBe("preview");
		const actions = { GITHUB_ACTIONS: "true", GITHUB_REF_NAME: "main" };
		expect(environmentOf({ ...actions, GITHUB_EVENT_NAME: "push" })).toBe("production");
		expect(environmentOf({ ...actions, GITHUB_EVENT_NAME: "pull_request" })).toBe("preview");
		expect(environmentOf({ ...actions, GITHUB_REF_NAME: "graduate-x" })).toBe("preview");
		expect(environmentOf({ WORKERS_CI: "1", WORKERS_CI_BRANCH: "main" })).toBe("production");
		expect(environmentOf({ CF_PAGES: "1", CF_PAGES_BRANCH: "feature" })).toBe("preview");
		expect(environmentOf({ CI: "1" }, { productionBranches: ["live"] }, "live")).toBe("production");
		expect(environmentOf({ CI: "1" }, {}, "HEAD-detached")).toBe("preview");
		// Told by name, the site; else the root's package name.
		expect(siteOf("/nowhere", { PLOVENT_SITE: "docs" })).toBe("docs");
		expect(siteOf("/nowhere", {}, {}, "repo")).toBe("repo");
		expect(siteOf(new URL("..", import.meta.url).pathname, {})).toBe("@plovent/vite");
	});

	it("is refused in words where it is not a manifest, or the token cannot write", async () => {
		const deployment = deploymentOf(new MemoryFlagStore());
		await expect(
			uploadCodeReferences(deployment, { ...manifest(["a"]), format: 2 as never }),
		).rejects.toThrow(/answered 400 invalid_value: The manifest's format: 1/u);
		await expect(
			uploadCodeReferences(deploymentOf(new MemoryFlagStore(), "prc_unknown"), manifest(["a"])),
		).rejects.toThrow(/answered 401.*is the token right/u);
	});
});
