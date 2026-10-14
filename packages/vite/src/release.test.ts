/**
 * The build's release as posthog-cli works it out (`cli/src/utils/git.rs`,
 * `cli/src/sourcemaps/args.rs` and `cli/src/api/releases.rs` in PostHog's
 * repository at `e519ba6304`, MIT): its golden `hash_id`s, its packed
 * versions, its credential stripping, and git, CI and options in their order.
 */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { gitInfo, packVersion, releaseHashId, releaseInfo, stripCredentials } from "./release.ts";
import { git } from "./tests/projects.ts";

describe("the release's hash id", () => {
	it("is posthog-cli's, for its golden vectors", () => {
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
			expect(releaseHashId(name, packVersion(version, build) as string)).toBe(expected);
		}
	});

	it("packs a build into the version, as the CLI does", () => {
		expect(packVersion("1.0", "42")).toBe("1.0+42");
		expect(packVersion("1.0", undefined)).toBe("1.0");
		expect(packVersion(undefined, "42")).toBe("42");
		expect(packVersion(undefined, undefined)).toBeUndefined();
	});
});

describe("a git remote's credentials", () => {
	it("are taken out, or the remote refused, as the CLI's cases say", () => {
		const cases: Array<[string, string | undefined]> = [
			[
				"https://x-access-token:ghs_abc123def456@github.com/owner/repo.git",
				"https://github.com/owner/repo.git",
			],
			["https://user:secret@host/owner/repo.git", "https://host/owner/repo.git"],
			["https://token@github.com/owner/repo.git", "https://github.com/owner/repo.git"],
			[
				"https://user:secret@git.example.com:8443/owner/repo.git",
				"https://git.example.com:8443/owner/repo.git",
			],
			["https://github.com/owner/repo.git?token=ghs_abc", "https://github.com/owner/repo.git"],
			[
				"https://github.com/owner/repo.git#access_token=ghs_abc",
				"https://github.com/owner/repo.git",
			],
			["git@github.com:owner/repo.git?token=ghs_abc", "git@github.com:owner/repo.git"],
			["https://github.com/owner/repo.git", "https://github.com/owner/repo.git"],
			["git@github.com:owner/repo.git", "git@github.com:owner/repo.git"],
			["https://github.com/ghs_abc123def456@github.com/owner/repo.git", undefined],
			["https://github.com/owner/repo@v2.git", undefined],
			["git@github.com:ghs_abc123@owner/repo.git", undefined],
			["https://user:ghp_abc123?x@github.com/owner/repo.git", undefined],
			["https://user:ghp_abc123#x@github.com/owner/repo.git", undefined],
		];
		for (const [given, expected] of cases) expect(stripCredentials(given), given).toBe(expected);
	});
});

describe("where the release comes from", () => {
	let repo: string;
	let bare: string;
	let sha: string;

	beforeAll(async () => {
		repo = await mkdtemp(join(tmpdir(), "plovent-release-"));
		bare = await mkdtemp(join(tmpdir(), "plovent-release-bare-"));
		await writeFile(
			join(repo, "package.json"),
			JSON.stringify({ name: "from-package", version: "9.9.9" }),
		);
		await writeFile(
			join(bare, "package.json"),
			JSON.stringify({ name: "from-package", version: "9.9.9" }),
		);
		git(repo, "init", "--quiet");
		git(repo, "remote", "add", "origin", "git@github.com:acme/site.git");
		git(repo, "add", "--all");
		git(repo, "commit", "--quiet", "-m", "one");
		sha = git(repo, "rev-parse", "HEAD");
	});

	afterAll(async () => {
		await rm(repo, { recursive: true, force: true });
		await rm(bare, { recursive: true, force: true });
	});

	it("reads git: the repository's name, its commit, its branch and its remote", () => {
		expect(gitInfo(repo, {})).toEqual({
			remote_url: "git@github.com:acme/site.git",
			repo_name: "site",
			branch: "main",
			commit_id: sha,
		});
		expect(releaseInfo(repo, {}, {})).toMatchObject({
			name: "site",
			version: sha,
			hashId: releaseHashId("site", sha),
		});
	});

	it("reads GitHub Actions' variables ahead of the repository, as the CLI does", () => {
		const env = {
			GITHUB_ACTIONS: "true",
			GITHUB_SHA: "abc123",
			GITHUB_REF_NAME: "release",
			GITHUB_REPOSITORY: "acme/web",
			GITHUB_SERVER_URL: "https://github.com",
		};
		expect(gitInfo(repo, env)).toEqual({
			remote_url: "https://github.com/acme/web.git",
			repo_name: "web",
			branch: "release",
			commit_id: "abc123",
		});
	});

	it("reads Workers Builds' and Pages' commit where there is no repository", () => {
		expect(gitInfo(bare, { WORKERS_CI_COMMIT_SHA: "def456", WORKERS_CI_BRANCH: "main" })).toEqual({
			branch: "main",
			commit_id: "def456",
		});
		expect(gitInfo(bare, { CF_PAGES_COMMIT_SHA: "fed654", CF_PAGES_BRANCH: "preview" })).toEqual({
			branch: "preview",
			commit_id: "fed654",
		});
		expect(gitInfo(bare, {})).toBeUndefined();
	});

	it("takes options over variables over git, then package.json, and a build into the version", () => {
		expect(
			releaseInfo(
				repo,
				{ name: "given", version: "1.2.3", build: "7" },
				{ PLOVENT_RELEASE_NAME: "env" },
			),
		).toMatchObject({
			name: "given",
			version: "1.2.3+7",
		});
		expect(
			releaseInfo(
				repo,
				{},
				{ PLOVENT_RELEASE_NAME: "env", PLOVENT_RELEASE_VERSION: "4.5", PLOVENT_RELEASE_BUILD: "2" },
			),
		).toMatchObject({ name: "env", version: "4.5+2", git: { commit_id: sha } });
		expect(releaseInfo(bare, {}, {})).toMatchObject({ name: "from-package", version: "9.9.9" });
		expect(releaseInfo(bare, {}, {})?.git).toBeUndefined();
	});
});
