/**
 * Which release a build is: its name and version, and the git commit behind
 * it, worked out once per build. As posthog-cli works them out
 * (`cli/src/utils/git.rs` and `cli/src/api/releases.rs` in PostHog's
 * repository, MIT): a release is named after its repository and versioned by
 * its commit, unless told otherwise, and found again by the SHA-512 of the two,
 * its `hash_id`, so the plugin and the CLI land on the same release.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, join } from "node:path";

/** What git says about the build, as posthog-cli sends it in a release's metadata. */
export interface GitInfo {
	remote_url?: string;
	repo_name?: string;
	branch: string;
	commit_id: string;
}

export interface ReleaseOptions {
	/** The release's name. Default: `PLOVENT_RELEASE_NAME`, else the git repository's name, else package.json's. */
	name?: string;
	/** Its version. Default: `PLOVENT_RELEASE_VERSION`, else the git commit, else package.json's. */
	version?: string;
	/** A build number, kept in the version as `version+build`. Default: `PLOVENT_RELEASE_BUILD`. */
	build?: string;
}

export interface ReleaseInfo {
	name: string;
	/** The version, with the build after a `+` where there is one. */
	version: string;
	/** The SHA-512 of name and version that finds the release again. */
	hashId: string;
	git?: GitInfo;
}

type Env = Record<string, string | undefined>;

const nonEmpty = (value: string | undefined) =>
	value === undefined || value.trim() === "" ? undefined : value.trim();

/** posthog-cli's `content_hash([name, version])`: SHA-512 over the two, as hex. */
export function releaseHashId(name: string, version: string): string {
	return createHash("sha512").update(name).update(version).digest("hex");
}

/** posthog-cli's `pack_version`: a build makes a release of its own. */
export function packVersion(version: string | undefined, build: string | undefined) {
	if (version !== undefined && build !== undefined) return `${version}+${build}`;
	return version ?? build;
}

/**
 * A git remote without what could be a secret in it: its user and password,
 * query and fragment. Undefined where what is left could still be one, as
 * posthog-cli refuses it (`strip_credentials`).
 */
export function stripCredentials(url: string): string | undefined {
	const cut = url.search(/[?#]/u);
	const trimmed = cut === -1 ? url : url.slice(0, cut);
	// Cutting the query can cut an `@` with it, and then nothing tells a
	// malformed credential from a query holding one.
	if (url.includes("@") && !trimmed.includes("@")) return undefined;
	if (!trimmed.includes("://")) {
		// An SCP-like remote, `git@host:owner/repo.git`: its `git` is no secret.
		const colon = trimmed.indexOf(":");
		const path = colon === -1 ? "" : trimmed.slice(colon + 1);
		return path.includes("@") ? undefined : trimmed;
	}
	let parsed: URL;
	try {
		parsed = new URL(trimmed);
	} catch {
		return trimmed.includes("@") ? undefined : trimmed;
	}
	parsed.username = "";
	parsed.password = "";
	const clean = parsed.href;
	return clean.includes("@") ? undefined : clean;
}

const withGitSuffix = (url: string) => (url.endsWith(".git") ? url : `${url}.git`);

function repoNameOf(remote: string | undefined): string | undefined {
	if (!remote) return undefined;
	const last = remote.replace(/\/+$/u, "").split(/[/:]/u).pop();
	const name = last?.replace(/\.git$/u, "");
	return name ? name : undefined;
}

/** git's answer, or undefined where git is missing or the root is no repository. */
function git(root: string, args: string[]): string | undefined {
	try {
		return nonEmpty(
			execFileSync("git", args, {
				cwd: root,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
				timeout: 10_000,
			}),
		);
	} catch {
		return undefined;
	}
}

function localGit(root: string): GitInfo | undefined {
	const commit = git(root, ["rev-parse", "HEAD"]);
	if (!commit) return undefined;
	const head = git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
	// `origin` is the remote a release belongs to; else the first there is.
	const remoteName = git(root, ["config", "--get", "remote.origin.url"])
		? "origin"
		: git(root, ["remote"])?.split("\n")[0];
	const rawRemote = remoteName
		? git(root, ["config", "--get", `remote.${remoteName}.url`])
		: undefined;
	const remote = rawRemote ? stripCredentials(rawRemote) : undefined;
	// Named after its remote, else its directory, as posthog-cli names it.
	const toplevel = git(root, ["rev-parse", "--show-toplevel"]);
	const name = repoNameOf(remote) ?? (toplevel ? basename(toplevel) : undefined);
	return {
		...(remote ? { remote_url: withGitSuffix(remote) } : {}),
		...(name ? { repo_name: name } : {}),
		branch: !head || head === "HEAD" ? "HEAD-detached" : head,
		commit_id: commit,
	};
}

/**
 * The build's git commit: from GitHub Actions' or Vercel's variables as
 * posthog-cli reads them, else from the repository itself, else from what
 * Cloudflare's Workers Builds and Pages set.
 */
export function gitInfo(root: string, env: Env): GitInfo | undefined {
	if (env.GITHUB_ACTIONS && env.GITHUB_SHA && env.GITHUB_REF_NAME && env.GITHUB_REPOSITORY) {
		const server = env.GITHUB_SERVER_URL ?? "https://github.com";
		return {
			remote_url: `${server}/${env.GITHUB_REPOSITORY}.git`,
			repo_name: env.GITHUB_REPOSITORY.split("/").pop() as string,
			branch: env.GITHUB_REF_NAME,
			commit_id: env.GITHUB_SHA,
		};
	}
	if (
		env.VERCEL &&
		env.VERCEL_GIT_COMMIT_SHA &&
		env.VERCEL_GIT_COMMIT_REF &&
		env.VERCEL_GIT_REPO_SLUG
	) {
		const hosts: Record<string, string> = {
			github: "https://github.com",
			gitlab: "https://gitlab.com",
			bitbucket: "https://bitbucket.org",
		};
		const host = env.VERCEL_GIT_PROVIDER ? hosts[env.VERCEL_GIT_PROVIDER] : undefined;
		return {
			...(host && env.VERCEL_GIT_REPO_OWNER
				? { remote_url: `${host}/${env.VERCEL_GIT_REPO_OWNER}/${env.VERCEL_GIT_REPO_SLUG}.git` }
				: {}),
			repo_name: env.VERCEL_GIT_REPO_SLUG,
			branch: env.VERCEL_GIT_COMMIT_REF,
			commit_id: env.VERCEL_GIT_COMMIT_SHA,
		};
	}
	const local = localGit(root);
	if (local) return local;
	const commit = env.WORKERS_CI_COMMIT_SHA ?? env.CF_PAGES_COMMIT_SHA;
	const branch = env.WORKERS_CI_BRANCH ?? env.CF_PAGES_BRANCH;
	return commit ? { branch: branch ?? "HEAD-detached", commit_id: commit } : undefined;
}

function packageJson(root: string): { name?: string; version?: string } {
	try {
		const parsed = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as Record<
			string,
			unknown
		>;
		return {
			...(typeof parsed.name === "string" ? { name: parsed.name } : {}),
			...(typeof parsed.version === "string" ? { version: parsed.version } : {}),
		};
	} catch {
		return {};
	}
}

/**
 * The build's release, or undefined where nothing names one: no option, no
 * variable, no git and no package.json name and version. A build without one
 * still resolves its frames, by chunk id; its exceptions carry no release.
 */
export function releaseInfo(
	root: string,
	options: ReleaseOptions,
	env: Env,
): ReleaseInfo | undefined {
	const repo = gitInfo(root, env);
	const pkg = packageJson(root);
	const name =
		nonEmpty(options.name) ?? nonEmpty(env.PLOVENT_RELEASE_NAME) ?? repo?.repo_name ?? pkg.name;
	const version = packVersion(
		nonEmpty(options.version) ??
			nonEmpty(env.PLOVENT_RELEASE_VERSION) ??
			repo?.commit_id ??
			pkg.version,
		nonEmpty(options.build) ?? nonEmpty(env.PLOVENT_RELEASE_BUILD),
	);
	if (!name || !version) return undefined;
	return { name, version, hashId: releaseHashId(name, version), ...(repo ? { git: repo } : {}) };
}
