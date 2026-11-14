/**
 * `@plovent/vite/lint`'s `literal-flag-key`, run by the workspace's oxlint as
 * a site's config loads it (`jsPlugins`): a key held in a variable is
 * refused where a flag is read, a literal passes, and other `.variant()`
 * calls are not Plovent's.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const SRC = dirname(fileURLToPath(import.meta.url));
const OXLINT = join(SRC, "..", "..", "..", "node_modules", ".bin", "oxlint");

const PAGE = `const key = "hero-test";
useVariant("hero-test");
useVariant(key);
getVariant(ctx, \`pricing-test\`);
getVariant(ctx, key);
Astro.locals.plovent.variant("hero-test");
Astro.locals.plovent.variant(key);
other.variant(key);
export const a = <Experiment flag="hero-test" variants={{}} />;
export const b = <Experiment flag={key} variants={{}} />;
export const c = <Experiment {...props} />;
export const d = <Other flag={key} />;
`;

it("refuses a flag's key that is not a literal where it is read", async () => {
	const dir = await mkdtemp(join(tmpdir(), "plovent-lint-"));
	try {
		await writeFile(
			join(dir, ".oxlintrc.json"),
			JSON.stringify({
				jsPlugins: [join(SRC, "lint.ts")],
				categories: { correctness: "off" },
				rules: { "plovent/literal-flag-key": "error" },
			}),
		);
		await writeFile(join(dir, "page.tsx"), PAGE);
		const output = await new Promise<string>((done) => {
			execFile(
				OXLINT,
				["-c", join(dir, ".oxlintrc.json"), "--format", "unix", join(dir, "page.tsx")],
				{ cwd: dir },
				(_error, stdout, stderr) => done(`${stdout}${stderr}`),
			);
		});
		const lines = output
			.split("\n")
			.filter((line) => line.includes("literal-flag-key"))
			.map((line) => /page\.tsx:(\d+):/u.exec(line)?.[1]);
		expect(lines, output).toEqual(["3", "5", "7", "10", "11"]);
	} finally {
		await rm(dir, { recursive: true, force: true });
	}
}, 60_000);
