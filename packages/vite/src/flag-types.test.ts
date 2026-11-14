/**
 * `plovent types`: the project's flags as `GET /v0/flags` lists them, written
 * as `PloventFlags`, with each flag's variants as `variantOf` gives them; and
 * a site checked against the file: the project's keys and variants pass, any
 * other key or branch fails, as does a key that is not a literal.
 */

import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { run } from "./cli.ts";
import { flagTypes, flagVariants, type ListedFlag, listFlags } from "./flag-types.ts";

const SRC = dirname(fileURLToPath(import.meta.url));
const PACKAGE = join(SRC, "..");

const flags: ListedFlag[] = [
	{
		key: "signup-cta-test",
		name: "Signup CTA */ test",
		active: true,
		filters: {
			default_value: false,
			rules: [
				{
					rule_type: "experiment",
					value: undefined,
					variants: [{ key: "control" }, { key: "test" }],
				},
			],
		},
	},
	{
		key: "new-pricing",
		active: true,
		filters: { default_value: false, rules: [{ rule_type: "percentage_rollout", value: true }] },
	},
	{
		key: "hero-copy",
		active: false,
		filters: {
			default_value: "Ship",
			rules: [
				{ rule_type: "targeted_release", value: "Ship faster" },
				{ rule_type: "targeted_release", value: { headline: "Ship" } },
			],
		},
	},
	{ key: "empty", filters: { default_value: null, rules: [] } },
];

describe("flagVariants", () => {
	it("gives an experiment's variant keys, string values and booleans, an object's as true", () => {
		expect(flagVariants(flags[0] as ListedFlag)).toEqual(["control", "test", false]);
		expect(flagVariants(flags[1] as ListedFlag)).toEqual([true, false]);
		expect(flagVariants(flags[2] as ListedFlag)).toEqual(["Ship", "Ship faster", true]);
		expect(flagVariants(flags[3] as ListedFlag)).toEqual([]);
	});
});

describe("flagTypes", () => {
	it("writes PloventFlags, sorted by key, with each flag's variants", () => {
		expect(flagTypes(flags))
			.toBe(`// The project's flags and their variants, written by \`plovent types\` from the
// deployment: run it again when they change, rather than editing this file.

import "@plovent/vite/variants";

declare module "@plovent/vite/variants" {
	interface PloventFlags {
		"empty": never;
		/** Off: it gives no variant, and the page its default. */
		"hero-copy": "Ship" | "Ship faster" | true;
		"new-pricing": boolean;
		/** Signup CTA * / test */
		"signup-cta-test": "control" | "test" | false;
	}
}
`);
	});
});

/** A deployment listing `flags` to a token holding feature_flag:read. */
const deployment = (async (input: RequestInfo | URL, init?: RequestInit) => {
	const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
	const headers = new Headers(init?.headers);
	if (headers.get("authorization") !== "Bearer phx_flags") {
		return new Response(null, { status: 403 });
	}
	if (url === "https://plovent.example.com/v0/flags") return Response.json({ flags });
	return new Response(null, { status: 404 });
}) as typeof fetch;

describe("listFlags", () => {
	it("lists the project's flags, and says why where it cannot", async () => {
		const source = { host: "https://plovent.example.com/", fetch: deployment };
		expect(await listFlags({ ...source, token: "phx_flags" })).toEqual(flags);
		await expect(listFlags({ ...source, token: "phx_other" })).rejects.toThrow(
			"refused the token (403): it needs feature_flag:read",
		);
	});
});

describe("plovent types", () => {
	it("writes the file from the site's environment, then says it is current, and checks it", async () => {
		const dir = await mkdtemp(join(tmpdir(), "plovent-types-"));
		try {
			await writeFile(
				join(dir, ".env"),
				"PLOVENT_HOST=https://plovent.example.com\nPLOVENT_FLAGS_TOKEN=phx_flags\n",
			);
			const lines: string[] = [];
			const io = {
				cwd: dir,
				env: {},
				fetch: deployment,
				out: (line: string) => lines.push(line),
				err: (line: string) => lines.push(line),
			};
			expect(await run(["types"], io)).toBe(0);
			expect(await readFile(join(dir, "src", "plovent-flags.d.ts"), "utf8")).toBe(flagTypes(flags));
			expect(await run(["types"], io)).toBe(0);
			expect(await run(["types", "--check"], io)).toBe(0);
			await writeFile(join(dir, "src", "plovent-flags.d.ts"), "// old\n");
			expect(await run(["types", "--check"], io)).toBe(1);
			expect(lines).toEqual([
				"plovent types: src/plovent-flags.d.ts written.",
				"plovent types: src/plovent-flags.d.ts is current.",
				"plovent types: src/plovent-flags.d.ts is not current: run `plovent types`.",
			]);
			expect(await run(["types"], { ...io, cwd: join(dir, "src") })).toBe(1);
			expect(lines.at(-1)).toContain("set PLOVENT_HOST");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});

/** A site's TSX, checked with the project's flags by the workspace's `tsc`: its errors, by line. */
async function check(site: string): Promise<string[]> {
	const dir = await mkdtemp(join(tmpdir(), "plovent-site-"));
	try {
		await writeFile(join(dir, "plovent-flags.d.ts"), flagTypes(flags));
		await writeFile(join(dir, "page.tsx"), site);
		// `virtual:plovent/server`'s type, which client.d.ts names: the Worker's built declarations
		// reach its unpublished dependencies' sources, which need the Workers' own types. Not read here.
		await writeFile(
			join(dir, "worker.d.ts"),
			"export type WorkerOptions = Record<string, unknown>;\n",
		);
		const types = join(PACKAGE, "node_modules", "@types", "react");
		await writeFile(
			join(dir, "tsconfig.json"),
			JSON.stringify({
				compilerOptions: {
					strict: true,
					noEmit: true,
					jsx: "react-jsx",
					module: "preserve",
					moduleResolution: "bundler",
					target: "es2023",
					lib: ["es2023", "dom"],
					allowImportingTsExtensions: true,
					skipLibCheck: true,
					types: [],
					paths: {
						"@plovent/vite/variants": [join(SRC, "variants.ts")],
						"@plovent/vite/react": [join(SRC, "react.ts")],
						"@plovent/worker": [join(dir, "worker.d.ts")],
						"react/jsx-runtime": [join(types, "jsx-runtime.d.ts")],
						react: [join(types, "index.d.ts")],
					},
				},
				files: ["plovent-flags.d.ts", "page.tsx", join(PACKAGE, "client.d.ts")],
			}),
		);
		const tsc = join(
			dirname(createRequire(join(PACKAGE, "package.json")).resolve("typescript/package.json")),
			"bin",
			"tsc",
		);
		const output = await new Promise<string>((done) => {
			execFile(process.execPath, [tsc, "-p", dir], (_error, stdout, stderr) =>
				done(`${stdout}${stderr}`),
			);
		});
		return output
			.split("\n")
			.filter((line) => line.includes("error TS"))
			.map((line) => {
				const where = /([^/\\]+)\((\d+),\d+\): (.*)$/u.exec(line);
				return where ? `${where[1]}:${where[2]}: ${where[3]}` : line;
			});
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}

describe("a site checked against its flags", () => {
	it("takes the project's keys and variants, and refuses any other", async () => {
		const errors = await check(`import { Experiment, useVariant } from "@plovent/vite/react";
import { getVariant } from "@plovent/vite/variants";

export function Page() {
	const cta: "control" | "test" | false | undefined = useVariant("signup-cta-test").variant;
	const on: boolean | undefined = getVariant(null, "new-pricing").variant;
	useVariant("no-such-flag");
	const key: string = "signup-cta-test";
	useVariant(key);
	return [
		cta,
		on,
		<Experiment flag="signup-cta-test" variants={{ control: <p>a</p>, test: <p>b</p>, false: null }} />,
		<Experiment flag="signup-cta-test" variants={{ treatment: <p>c</p> }} />,
		<Experiment flag="new-pricing" variants={{ true: <p>on</p> }} />,
	];
}
`);
		expect(errors.map((error) => error.split(": ")[0])).toEqual([
			"page.tsx:7",
			"page.tsx:9",
			"page.tsx:14",
		]);
		expect(errors[0]).toContain('"no-such-flag"');
		expect(errors[2]).toContain("treatment");
	}, 60_000);
});
