import { describe, expect, it } from "vitest";
import { type Asking, boundBy, confirmBucket } from "./empty-bucket.ts";

/** Two Worker configs as this repository keeps them: a deployment's, its backup waiting commented out. */
const CONFIGS = {
	"apps/edge-self/wrangler.jsonc": [
		'  "vars": { "R2_SQL_BUCKET": "plovent-test" },',
		'  "r2_buckets": [',
		'    { "binding": "TABLES", "bucket_name": "plovent-test" },',
		'    // { "binding": "BACKUP", "bucket_name": "plovent-test-backup" },',
		"  ],",
	].join("\n"),
	"apps/auth/wrangler.jsonc": '{ "name": "plovent-test-auth" }',
};

function asking(typed = "") {
	const said: string[] = [];
	const prompts: string[] = [];
	const io: Asking = {
		configs: CONFIGS,
		ask: async (prompt) => {
			prompts.push(prompt);
			return typed;
		},
		say: (line) => said.push(line),
	};
	return { io, said, prompts };
}

describe("the destructive scripts' confirmation", () => {
	it("finds the configs that bind a bucket, and its backup's, as the teardown reads them", () => {
		expect(boundBy("plovent-test", CONFIGS)).toEqual(["apps/edge-self/wrangler.jsonc"]);
		// The backup of a bucket a config binds, whether or not the config binds it yet.
		expect(
			boundBy("plovent-test-backup", { "a/wrangler.jsonc": '"bucket_name": "plovent-test"' }),
		).toEqual(["a/wrangler.jsonc"]);
		expect(boundBy("plovent-tes", CONFIGS)).toEqual([]);
		expect(boundBy("scratch", CONFIGS)).toEqual([]);
		// A name is written into a pattern: nothing but a bucket's.
		expect(() => boundBy(".*", CONFIGS)).toThrow(/not a bucket's name/u);
	});

	it("refuses a bucket a deployment's config binds, typed or said confirmed, unless told it is meant", async () => {
		const typed = asking("plovent-test");
		expect(
			await confirmBucket("delete every object in", "acct", "plovent-test", [], typed.io),
		).toBe(false);
		expect(typed.prompts).toEqual([]);
		expect(typed.said[0]).toContain(
			"REFUSED: the bucket plovent-test is bound by apps/edge-self/wrangler.jsonc",
		);
		const said = asking();
		expect(
			await confirmBucket(
				"empty",
				"acct",
				"plovent-test",
				["--confirmed", "plovent-test"],
				said.io,
			),
		).toBe(false);
		expect(
			await confirmBucket(
				"empty",
				"acct",
				"plovent-test-backup",
				["--confirmed", "plovent-test-backup"],
				said.io,
			),
		).toBe(false);
		// Meant, and still only once its name is typed.
		expect(await confirmBucket("empty", "acct", "plovent-test", ["--bound"], asking().io)).toBe(
			false,
		);
		expect(
			await confirmBucket("empty", "acct", "plovent-test", ["--bound"], asking("plovent-test").io),
		).toBe(true);
	});

	it("deletes only once the bucket's name is typed, or said to have been", async () => {
		const wrong = asking("yes");
		expect(await confirmBucket("delete every object in", "acct", "scratch", [], wrong.io)).toBe(
			false,
		);
		expect(wrong.prompts[0]).toContain(
			"This will delete every object in the bucket scratch of account acct. Type the bucket's name, scratch",
		);
		expect(wrong.said).toEqual(["Nothing deleted."]);
		// Nobody there to type: nothing.
		expect(await confirmBucket("empty", "acct", "scratch", [], asking("").io)).toBe(false);
		expect(await confirmBucket("empty", "acct", "scratch", [], asking("scratch\n").io)).toBe(true);
		// As infra/teardown.sh says it, having asked: unasked. Another bucket's name is no confirmation.
		const told = asking();
		expect(
			await confirmBucket("empty", "acct", "scratch", ["--confirmed", "scratch"], told.io),
		).toBe(true);
		expect(told.prompts).toEqual([]);
		expect(await confirmBucket("empty", "acct", "scratch", ["--confirmed", "other"], told.io)).toBe(
			false,
		);
		expect(await confirmBucket("empty", "acct", "scratch", ["--confirmed"], told.io)).toBe(false);
	});
});
