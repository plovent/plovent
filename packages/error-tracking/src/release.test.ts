/**
 * An exception's release, held to cymbal's tests (`frames/releases.rs` and
 * `stages/resolution/event_release.rs` at `6e7cc9f`), and the release
 * reaching the event through the batch's lookup.
 */

import { describe, expect, it } from "vitest";
import { processExceptions } from "./process.ts";
import {
	backfillAppProperties,
	MAX_RELEASE_TEXT_CHARS,
	mobileHashFromProps,
	mobileReleaseHashId,
	releaseInfo,
	unpackVersion,
} from "./release.ts";
import { frameCache, SymbolCaches } from "./resolver.ts";
import { NO_SOURCE_MAPS } from "./frames.ts";
import { memoryIssueStore } from "./store.ts";
import type { StoredRelease } from "./symbolstore.ts";

const record = (metadata: unknown, fields: Partial<StoredRelease> = {}): StoredRelease => ({
	id: "00000000-0000-0000-0000-000000000000",
	hash_id: "hash",
	version: "1.0",
	project: "com.app",
	metadata,
	created_at: Date.parse("2026-10-02T12:00:00Z"),
	...fields,
});

describe("releases (`releases.rs`)", () => {
	it("release_hash_id_golden_vectors", async () => {
		const cases: Array<[string, string | undefined, string | undefined, string]> = [
			[
				"com.posthog.iosraw",
				"1.0",
				"1",
				"75605cac5268ba4bdc57b4c8336f6686802e88236ae4026418a18cabcde854d1015f18734489b8ec4c71c68773a027e5b880f7278b8ba6864a5334d76ef9eba6",
			],
			[
				"com.example.app",
				"1.0",
				"42",
				"5a7f7b504d81759fa4e15f8b3bbc77c694a9dc222cfcd06c801fae9619076e97909edf651087106af331aea76463449f015ccc41ccacbf19148329b1c2c35aa7",
			],
			[
				"com.example.app",
				"2.3",
				undefined,
				"09aeeb69b914985562d4aa39d13033abf0f90c753ef90b0148cb06b8aeadca7dd1dd853fa24c7cc51d18cf251bb7348eae58906347a217a98d74ba7ca5673b66",
			],
			[
				"com.example.app",
				undefined,
				"99",
				"5e925a3f2e9349f64ab88eede466b641a7332dc79d6f1901d931fb659704a0475fa77a3ca25c0a60b2919547de8d94117fbcc52448e83aa72787a3fe35f725ae",
			],
		];
		for (const [name, version, build, expected] of cases) {
			expect(await mobileReleaseHashId(name, version, build)).toBe(expected);
		}
	});

	it("unpack_version_recovers_the_build_pack_version_folded_in", () => {
		expect(unpackVersion("1.0+42")).toEqual(["1.0", "42"]);
		expect(unpackVersion("1.0.0+sha.abc+42")).toEqual(["1.0.0+sha.abc", "42"]);
		expect(unpackVersion("2.3")).toEqual(["2.3", undefined]);
		expect(unpackVersion("1.0.0+sha.abc")).toEqual(["1.0.0", "sha.abc"]);
		expect(unpackVersion("1.0+")).toEqual(["1.0+", undefined]);
	});

	it("event_remote_urls_drop_credentials_query_and_fragment", () => {
		const cases: Array<[string, string | undefined]> = [
			[
				"https://user:password@github.com/example/repo.git?token=query#access_token=fragment",
				"https://github.com/example/repo.git",
			],
			[
				"https://github.com/example/repo.git#access_token=fragment",
				"https://github.com/example/repo.git",
			],
			["https://github.com/example/repo.git", "https://github.com/example/repo.git"],
			["git@github.com:example/repo.git", "git@github.com:example/repo.git"],
			[
				"git@github.com:example/repo.git?token=query#access_token=fragment",
				"git@github.com:example/repo.git",
			],
			["https://github.com/ghs_tokenvalue@github.com/example/repo.git", undefined],
			["git@github.com:ghs_tokenvalue@example/repo.git", undefined],
			["ghs_tokenvalue@github.com:example/repo.git", undefined],
			["https://user:secret/@github.com/example/repo.git", undefined],
			["https://user:sec/ret@github.com/example/repo.git", undefined],
			["https://user:ghp_tokenvalue?x@github.com/example/repo.git", undefined],
			[
				"https://github.com/example/@scope/package.git",
				"https://github.com/example/@scope/package.git",
			],
		];
		for (const [remote, expected] of cases) {
			const info = releaseInfo(record({ git: { remote_url: remote, branch: "main" } }));
			const git = (info.metadata as { git: Record<string, unknown> }).git;
			expect(git.remote_url, remote).toBe(expected);
			expect("remote_url" in git, remote).toBe(expected !== undefined);
			expect(git.branch, remote).toBe("main");
		}
	});

	it("oversized_fields_are_clamped_but_sane_fields_survive", () => {
		const big = releaseInfo(
			record(
				{ git: { commit_id: "x".repeat(100_000) } },
				{ version: "v".repeat(10_000), project: "é".repeat(10_000) },
			),
		);
		expect(big.metadata).toBeUndefined();
		expect(Array.from(big.version as string)).toHaveLength(MAX_RELEASE_TEXT_CHARS);
		expect(Array.from(big.project as string)).toHaveLength(MAX_RELEASE_TEXT_CHARS);
		const small = releaseInfo(record({ git: { commit_id: "abc123" } }));
		expect(small).toEqual({
			id: "00000000-0000-0000-0000-000000000000",
			version: "1.0",
			project: "com.app",
			timestamp: "2026-10-02T12:00:00Z",
			metadata: { git: { commit_id: "abc123" } },
		});
	});
});

describe("an event's release (`event_release.rs`)", () => {
	it("numeric_and_string_build_hash_identically, non_mobile_event_yields_no_hash", async () => {
		const number = await mobileHashFromProps({
			$app_namespace: "com.app",
			$app_version: "1.0",
			$app_build: 1,
		});
		const string = await mobileHashFromProps({
			$app_namespace: "com.app",
			$app_version: "1.0",
			$app_build: "1",
		});
		expect(number).toBeDefined();
		expect(number).toBe(string);
		expect(mobileHashFromProps({ $app_version: "1.0" })).toBeUndefined();
	});

	it("the_release_fills_app_metadata_the_sdk_did_not_send", () => {
		const release = record(null, { project: "my-app", version: "1.2.3+42" });
		expect(backfillAppProperties({}, release)).toEqual({
			$app_namespace: "my-app",
			$app_version: "1.2.3",
			$app_build: "42",
		});
		const mobile = { $app_namespace: "com.example.app", $app_version: "1.0", $app_build: 7 };
		expect(backfillAppProperties(mobile, release)).toEqual(mobile);
		expect(
			backfillAppProperties(
				{ $app_namespace: null, $app_version: null, $app_build: null },
				release,
			),
		).toEqual({ $app_namespace: "my-app", $app_version: "1.2.3", $app_build: "42" });
	});

	const NOW = Date.parse("2026-10-02T12:00:00Z");
	const exception = (props: Record<string, unknown>, frames: unknown[] = []) => ({
		$exception_list: [{ type: "Error", value: "boom", stacktrace: { type: "raw", frames } }],
		...props,
	});

	/** One event processed in a project `setup` made, which also makes the event's properties. */
	async function processed(
		setup: (store: ReturnType<typeof memoryIssueStore>) => Promise<Record<string, unknown>>,
	) {
		const store = memoryIssueStore();
		const props = await setup(store);
		const [one] = await processExceptions(
			[{ uuid: "0192d0a8-0000-7000-8000-0000000000b1", timestamp: NOW, properties: props }],
			{
				rules: [],
				resolver: NO_SOURCE_MAPS,
				link: (items) => store.link(items, NOW),
				now: NOW,
				frames: frameCache(store, new SymbolCaches(), () => NOW),
			},
		);
		return (one as { properties: Record<string, unknown> }).properties;
	}

	it("reports the `$release_id` release, then a frame's set's, else none", async () => {
		expect((await processed(async () => exception({}))).$exception_release).toBeUndefined();
		const notAnId = await processed(async (store) => {
			await store.createRelease({ version: "2.0.0+7", project: "web" }, NOW);
			return exception({ $release_id: "not-a-uuid" });
		});
		expect(notAnId.$exception_release).toBeUndefined();

		let id = "";
		const props = await processed(async (store) => {
			id = (
				(await store.createRelease({ version: "2.0.0+7", project: "web" }, NOW)) as StoredRelease
			).id;
			return exception({ $release_id: id.toUpperCase() });
		});
		expect(props.$exception_release).toEqual({
			id,
			version: "2.0.0+7",
			project: "web",
			timestamp: "2026-10-02T12:00:00Z",
		});
		expect([props.$app_namespace, props.$app_version, props.$app_build]).toEqual([
			"web",
			"2.0.0",
			"7",
		]);

		const viaSet = await processed(async (store) => {
			const release = (await store.createRelease(
				{ version: "3.0", project: "web" },
				NOW,
			)) as StoredRelease;
			store.symbols.putSet({
				id: "0192d0a8-0000-7000-8000-0000000000c1",
				ref: "c1",
				storage_key: "symbolsets/c1",
				content_hash: "h",
				failure_reason: null,
				release_id: release.id,
				created_at: NOW,
				last_used: NOW,
				upload_token: null,
				upload_expires: null,
				upload_length: null,
				download_token: null,
				download_expires: null,
			});
			return exception({}, [
				{
					platform: "web:javascript",
					filename: "https://x/app.js",
					function: "f",
					lineno: 1,
					colno: 1,
					chunk_id: "c1",
				},
			]);
		});
		expect(viaSet.$exception_release).toMatchObject({ version: "3.0", project: "web" });
	});
});
