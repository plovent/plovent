/** The plugin's settings from `.env` files and the process, as Vite reads its own. */

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { parseDotenv, ploventEnv } from "./env.ts";

describe("a .env file", () => {
	it("reads lines, quotes, comments and export", () => {
		expect(
			parseDotenv(
				[
					"# a comment",
					"PLOVENT_HOST=https://plovent.example.com # the deployment",
					'export PLOVENT_PROJECT_TOKEN="phc_123"',
					"PLOVENT_RELEASE_NAME='single'",
					'PLOVENT_MULTI="a\\nb"',
					"not a line",
					"",
				].join("\n"),
			),
		).toEqual({
			PLOVENT_HOST: "https://plovent.example.com",
			PLOVENT_PROJECT_TOKEN: "phc_123",
			PLOVENT_RELEASE_NAME: "single",
			PLOVENT_MULTI: "a\nb",
		});
	});
});

describe("the plugin's environment", () => {
	let dir: string;

	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "plovent-env-"));
		await writeFile(
			join(dir, ".env"),
			"PLOVENT_HOST=https://from-env\nPLOVENT_PROJECT=one\nVITE_OTHER=x\n",
		);
		await writeFile(join(dir, ".env.local"), "PLOVENT_PROJECT=two\n");
		await writeFile(
			join(dir, ".env.production"),
			"PLOVENT_PROJECT=three\nPLOVENT_RELEASE_NAME=prod\n",
		);
		await writeFile(join(dir, ".env.production.local"), "PLOVENT_RELEASE_NAME=prod-local\n");
	});

	afterAll(async () => {
		await rm(dir, { recursive: true, force: true });
	});

	it("reads the files in Vite's order, the process's variables winning, PLOVENT_ only", () => {
		const env = ploventEnv(dir, "production", {
			PLOVENT_HOST: "https://from-process",
			PATH: "/bin",
		});
		expect(env).toEqual({
			PLOVENT_HOST: "https://from-process",
			PLOVENT_PROJECT: "three",
			PLOVENT_RELEASE_NAME: "prod-local",
		});
	});

	it("keeps the CI variables a release reads, from the process", () => {
		expect(
			ploventEnv(dir, "development", { WORKERS_CI_COMMIT_SHA: "abc", HOME: "/home" }),
		).toMatchObject({
			PLOVENT_PROJECT: "two",
			WORKERS_CI_COMMIT_SHA: "abc",
		});
	});
});
