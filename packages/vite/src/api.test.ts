/**
 * The release and symbol set calls against Plovent's own handlers, served
 * over HTTP (`tests/deployment.ts`), with a token holding
 * `error_tracking:write` and nothing else.
 */

import { readSourceAndMap } from "@plovent/error-tracking";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DeploymentError, resolveRelease, uploadSymbolSets } from "./api.ts";
import { releaseHashId } from "./release.ts";
import { encodeSourceAndMap } from "./symbol-data.ts";
import { startDeployment, type TestDeployment } from "./tests/deployment.ts";

const RELEASE = {
	name: "site",
	version: "abc123",
	hashId: releaseHashId("site", "abc123"),
	git: { branch: "main", commit_id: "abc123", repo_name: "site" },
};

const set = (chunkId: string, source: string, hash = `hash-of-${source}`) => ({
	chunkId,
	data: encodeSourceAndMap(
		source,
		JSON.stringify({ version: 3, sources: ["a.ts"], names: [], mappings: "AAAA" }),
	),
	contentHash: hash,
});

describe("calls to a deployment", () => {
	let deployment: TestDeployment;
	beforeEach(async () => {
		deployment = await startDeployment();
	});
	afterEach(async () => {
		await deployment.close();
	});
	const target = () => ({ host: deployment.url, token: deployment.token });

	it("makes the release once, and finds it after, however many builds ask at once", async () => {
		const ids = await Promise.all([
			resolveRelease(target(), RELEASE),
			resolveRelease(target(), RELEASE),
		]);
		expect(ids[0]).toBe(ids[1]);
		expect(await resolveRelease(target(), RELEASE)).toBe(ids[0]);
		expect(await deployment.issues.releases()).toMatchObject([
			{
				id: ids[0],
				project: "site",
				version: "abc123",
				hash_id: RELEASE.hashId,
				metadata: { git: RELEASE.git },
			},
		]);
	});

	it("uploads what the deployment lacks, and nothing it holds", async () => {
		expect(await uploadSymbolSets(target(), [set("c1", "one()"), set("c2", "two()")])).toEqual({
			uploaded: 2,
			present: 0,
		});
		deployment.requests.length = 0;
		expect(await uploadSymbolSets(target(), [set("c1", "one()"), set("c3", "three()")])).toEqual({
			uploaded: 1,
			present: 1,
		});
		expect(deployment.requests.filter((request) => request.startsWith("PUT "))).toHaveLength(1);
		const row = deployment.issues.symbols.sets().find((one) => one.ref === "c3");
		expect(
			readSourceAndMap(deployment.objects.get(row?.storage_key as string) as Uint8Array)
				.minifiedSource,
		).toBe("three()");
	});

	it("sends a chunk id once, where two chunks share their code", async () => {
		// One small script on two pages: the same code, the same id, two maps.
		expect(
			await uploadSymbolSets(target(), [
				set("c1", "same()"),
				set("c1", "same()"),
				set("c2", "two()"),
			]),
		).toEqual({ uploaded: 2, present: 0 });
		expect(
			deployment.issues.symbols
				.sets()
				.map((one) => one.ref)
				.sort(),
		).toEqual(["c1", "c2"]);
	});

	it("replaces a set whose content changed under the same chunk id", async () => {
		await uploadSymbolSets(target(), [set("c1", "one()")]);
		expect(await uploadSymbolSets(target(), [set("c1", "changed()")])).toEqual({
			uploaded: 1,
			present: 0,
		});
		const row = deployment.issues.symbols.sets().find((one) => one.ref === "c1");
		expect(row?.content_hash).toBe("hash-of-changed()");
	});

	it("says why it was refused, without the token", async () => {
		const wrong = "prc_wrong_token_value";
		const error = await uploadSymbolSets({ host: deployment.url, token: wrong }, [
			set("c1", "one()"),
		]).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(DeploymentError);
		expect((error as DeploymentError).status).toBe(401);
		expect((error as DeploymentError).message).toContain("is the token right");
		expect((error as DeploymentError).message).not.toContain(wrong);
	});

	it("waits no longer than its timeout for a deployment that never answers, once, and asks it nothing more for now", async () => {
		// A host that takes the connection and says nothing: each request hangs until it is given up.
		let asked = 0;
		const hang = ((_input: RequestInfo | URL, init?: RequestInit) =>
			new Promise<Response>((_resolve, reject) => {
				asked += 1;
				const signal = init?.signal;
				signal?.addEventListener("abort", () => reject(signal.reason as Error), { once: true });
			})) as typeof fetch;
		const silent = { host: "https://silent.example", token: "prc_x", fetch: hang, timeoutMs: 40 };
		const started = Date.now();
		const error = await resolveRelease(silent, RELEASE).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(DeploymentError);
		expect((error as Error).message).toMatch(
			/^GET \/v0\/error_tracking\/releases\/hash\/[0-9a-f]+ failed: no answer from https:\/\/silent\.example within 40 ms$/u,
		);
		// Not tried again: a second wait as long would tell the build nothing new.
		expect(asked).toBe(1);
		expect(Date.now() - started).toBeLessThan(2_000);
		// The build's next calls to it fail at once, saying why, without the token.
		const next = await uploadSymbolSets(silent, [set("c1", "one()")]).catch(
			(caught: unknown) => caught,
		);
		expect(next).toBeInstanceOf(DeploymentError);
		expect((next as Error).message).toContain("gave no answer a moment ago");
		expect((next as Error).message).not.toContain("prc_x");
		expect(asked).toBe(1);
		// Another deployment is asked as ever.
		expect(await resolveRelease(target(), RELEASE)).toMatch(/^[0-9a-f-]{36}$/u);
	});

	it("gives up on a deployment that is not there, saying where it called", async () => {
		const error = await resolveRelease(
			{ host: "http://127.0.0.1:9", token: "prc_x" },
			RELEASE,
		).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(DeploymentError);
		expect((error as Error).message).toMatch(
			/^GET \/v0\/error_tracking\/releases\/hash\/[0-9a-f]+ failed/u,
		);
	}, 30_000);
});
