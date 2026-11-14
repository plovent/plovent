/**
 * Generative Slots in the page (B1): a slot rendered on the server with a
 * slot experiment's variant hydrates in the browser with the same props and
 * no mismatch, and reports its exposure with `$slot` and `$slot_spec_hash`;
 * a variant that is not the deployed slot's, or does not pass its schema,
 * shows the code's own props and reports nothing; the hashes are the
 * deployment's (`@plovent/flags`' canonical JSON, SHA-256).
 *
 * In jsdom, made the test's globals here, as `react.test.ts` does.
 */

import { createHash } from "node:crypto";
import type { FlagRecord, FlagsBootstrap } from "@plovent/browser/flags";
import { toStandardJsonSchema } from "@valibot/to-json-schema";
import { JSDOM } from "jsdom";
import { act, createElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import * as v from "valibot";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { populateGlobal } from "vitest/runtime";
import { z } from "zod";
import { defineSlot, PloventProvider } from "./react.ts";
import { sha256Hex } from "./sha256.ts";
import {
	canonical,
	defineSlot as defineSlotDefinition,
	hashOf,
	jsonSchemaOf,
	resolveSlot,
	SLOT_COLLECTOR,
	SLOT_VALUE_LIMIT,
	schemaHashOf,
	specHashOf,
} from "./slots.ts";
import { type ExposureClient, forgetExposures, type PloventView } from "./variants.ts";

const dom = new JSDOM("<!doctype html><html><body></body></html>", {
	url: "https://site.example/",
	pretendToBeVisual: true,
});
populateGlobal(globalThis, dom.window, { bindFunctions: true });

interface Element {
	innerHTML: string;
	append(child: Element): void;
	remove(): void;
}
const document = dom.window.document as { createElement(tag: string): Element; body: Element };
const window = globalThis as { __PLOVENT_BOOTSTRAP__?: unknown };
const { hydrateRoot } = await import("react-dom/client");
type Root = ReturnType<typeof hydrateRoot>;

vi.mock("virtual:plovent/consent", () => ({ defineConsentElement() {} }));
vi.mock("virtual:plovent/privacy", () => ({ privacyNotice: async () => null }));
vi.mock("virtual:plovent/client", () => ({ plovent: Promise.resolve(undefined) }));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface HeroProps {
	headline: string;
	cta: "Start free" | "Book a demo";
	price: string;
}

function HeroView({ headline, cta, price }: HeroProps): ReactNode {
	return createElement("section", null, createElement("h1", null, headline), `${cta} ${price}`);
}

const heroSchema = z.object({
	headline: z.string().max(80),
	cta: z.enum(["Start free", "Book a demo"]),
});

const Hero = defineSlot({
	key: "hero",
	version: 2,
	schema: heroSchema,
	locked: ["price"],
	migrate: (from, props) =>
		from === 1
			? {
					...(props as { title: string; cta: string }),
					headline: (props as { title: string }).title,
					title: undefined,
				}
			: props,
	Default: HeroView,
});

const HASH = schemaHashOf(Hero.slot) as string;
const CODE: HeroProps = { headline: "Ship", cta: "Start free", price: "$9" };

/** A test variant's value, as the deployment keeps it. */
const variantValue = (props: unknown, fields: Record<string, unknown> = {}) => ({
	slot: "hero",
	v: 2,
	schema: HASH,
	props,
	assets: [],
	brand: null,
	checks: null,
	...fields,
});

const CONTROL = { slot: "hero" };
const BOLD = variantValue({ headline: "Ship faster", cta: "Book a demo" });

const viewOf = (variant: string, value: unknown): PloventView => ({
	experiments: { "hero-slot": { variant, value: value as never } },
});

const record = (variant: string, value: unknown): FlagRecord => ({
	key: "hero-slot",
	value: value as never,
	reason: { code: "experiment_split", condition_index: 0 },
	metadata: { id: 1, version: 1, config_version: 2, variant_key: variant, experiment_id: 7 },
});

const head = (variant: string, value: unknown): FlagsBootstrap => ({
	distinctId: "visitor-1",
	feedVersion: "feed-1",
	response: { flags: { "hero-slot": record(variant, value) }, errorsWhileComputingFlags: false },
});

function clientReporting() {
	const shown: Array<{ key: string; properties: Record<string, unknown> }> = [];
	const flags = {
		hasLoadedFlags: true,
		reportShown: (key: string, _record: FlagRecord, properties: Record<string, unknown> = {}) => {
			shown.push({ key, properties });
			return true;
		},
	};
	const client = {
		capture: () => {},
		getExtension: (name: string) => (name === "featureFlags" ? flags : undefined),
	} as unknown as ExposureClient;
	return { client, shown };
}

const app = (view: PloventView | null, client?: ExposureClient) =>
	createElement(PloventProvider, { bootstrap: view, client }, createElement(Hero, CODE));

const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
let root: Root | undefined;
let container: Element;

async function serveAndHydrate(view: PloventView, client: ExposureClient) {
	const html = renderToString(app(view));
	container.innerHTML = html;
	const parsed = container.innerHTML;
	const problems: unknown[] = [];
	const errors = vi.spyOn(console, "error").mockImplementation((...args) => problems.push(args));
	await act(async () => {
		root = hydrateRoot(
			container as unknown as Parameters<typeof hydrateRoot>[0],
			app(JSON.parse(JSON.stringify(view)) as PloventView, client),
			{ onRecoverableError: (error) => problems.push(error) },
		);
	});
	await settle();
	errors.mockRestore();
	return { html, parsed, problems };
}

describe("the hashes", () => {
	it("are SHA-256 of canonical JSON, as Node's own and the deployment's canonical text", () => {
		for (const text of [
			"",
			"abc",
			"x".repeat(55),
			"x".repeat(56),
			"x".repeat(64),
			"é漢字🙂".repeat(40),
		]) {
			expect(sha256Hex(text)).toBe(createHash("sha256").update(text, "utf8").digest("hex"));
		}
		expect(canonical({ b: [1, { d: null, c: "x" }], a: undefined, e: true })).toBe(
			'{"b":[1,{"c":"x","d":null}],"e":true}',
		);
		const value = { slot: "hero", v: 1, props: { b: 1, a: "é" } };
		expect(hashOf(value)).toBe(
			createHash("sha256").update('{"props":{"a":"é","b":1},"slot":"hero","v":1}').digest("hex"),
		);
		expect(specHashOf(value)).toBe(hashOf(value));
	});

	it("hash a slot's JSON Schema, draft 2020-12, the same for the same schema however its keys come", () => {
		expect(jsonSchemaOf(Hero.slot)).toMatchObject({
			type: "object",
			required: ["headline", "cta"],
		});
		expect(HASH).toBe(hashOf(z.toJSONSchema(heroSchema, { target: "draft-2020-12", io: "input" })));
		const again = defineSlotDefinition({
			key: "hero",
			version: 2,
			schema: z.object({
				cta: z.enum(["Start free", "Book a demo"]),
				headline: z.string().max(80),
			}),
		});
		// `required` lists them in the schema's order, which the hash keeps.
		expect(schemaHashOf(again)).not.toBe(HASH);
		const other = defineSlotDefinition({
			key: "hero",
			version: 2,
			schema: z.object({ headline: z.string() }),
		});
		expect(schemaHashOf(other)).not.toBe(HASH);
	});
});

describe("defineSlot", () => {
	it("refuses a schema that exports no JSON Schema, and a version that is no whole number from 1", () => {
		const bare = {
			"~standard": { version: 1, vendor: "x", validate: (value: unknown) => ({ value }) },
		};
		expect(() => defineSlotDefinition({ key: "a", version: 1, schema: bare as never })).toThrow(
			/exports no JSON Schema/u,
		);
		expect(() => defineSlotDefinition({ key: "a", version: 0, schema: heroSchema })).toThrow(
			/version/u,
		);
		expect(() => defineSlotDefinition({ key: "a", version: 1.5, schema: heroSchema })).toThrow(
			/version/u,
		);
	});

	it("takes Valibot through toStandardJsonSchema, and adds itself to the build's collector where one is set", () => {
		const collected: unknown[] = [];
		(globalThis as Record<symbol, unknown>)[SLOT_COLLECTOR] = collected;
		try {
			const slot = defineSlotDefinition({
				key: "lead",
				version: 1,
				schema: toStandardJsonSchema(v.object({ title: v.pipe(v.string(), v.maxLength(60)) })),
			});
			expect(collected).toEqual([slot]);
			expect(jsonSchemaOf(slot)).toMatchObject({ properties: { title: { maxLength: 60 } } });
			const shown = resolveSlot(
				slot,
				viewOf("b", { slot: "lead", v: 1, schema: schemaHashOf(slot), props: { title: "Hi" } }),
				{ title: "Hello" },
			);
			expect(shown).toMatchObject({ state: "variant", props: { title: "Hi" } });
		} finally {
			delete (globalThis as Record<symbol, unknown>)[SLOT_COLLECTOR];
		}
	});
});

describe("resolveSlot", () => {
	const shown = (value: unknown) => resolveSlot(Hero.slot, viewOf("bold", value), CODE);

	it("shows a variant's props over the code's, the locked ones always the code's", () => {
		expect(shown(BOLD)).toEqual({
			slot: "hero",
			props: { headline: "Ship faster", cta: "Book a demo", price: "$9" },
			state: "variant",
			flag: "hero-slot",
			variant: "bold",
			specHash: hashOf(BOLD),
			exposed: true,
		});
	});

	it("shows the control's own props, an arm whose exposure counts", () => {
		expect(resolveSlot(Hero.slot, viewOf("control", CONTROL), CODE)).toMatchObject({
			props: CODE,
			state: "control",
			variant: "control",
			specHash: hashOf(CONTROL),
			exposed: true,
		});
	});

	it("shows the code's props, reported as no exposure, for each variant it cannot show", () => {
		const cases: Array<[string, unknown]> = [
			["invalid props", variantValue({ headline: "x".repeat(81), cta: "Start free" })],
			["a value outside the enum", variantValue({ headline: "Hi", cta: "Buy now" })],
			["a locked prop", variantValue({ headline: "Hi", cta: "Start free", price: "$0" })],
			["another version", variantValue({ headline: "Hi", cta: "Start free" }, { v: 3 })],
			[
				"another schema",
				variantValue({ headline: "Hi", cta: "Start free" }, { schema: "0".repeat(64) }),
			],
			["props that are no object", variantValue(["Hi"])],
			["no version", variantValue({ headline: "Hi", cta: "Start free" }, { v: "2" })],
			[
				"over 8 KB",
				variantValue(
					{ headline: "Hi", cta: "Start free" },
					{ checks: "x".repeat(SLOT_VALUE_LIMIT) },
				),
			],
		];
		for (const [what, value] of cases) {
			const result = shown(value);
			expect(result.state, what).toBe("invalid");
			expect(result.props, what).toBe(CODE);
			expect(result.exposed, what).toBe(false);
		}
	});

	it("shows a variant of an older version through migrate, checked against this version's schema", () => {
		const old = variantValue(
			{ title: "Ship sooner", cta: "Start free" },
			{ v: 1, schema: "1".repeat(64) },
		);
		expect(shown(old)).toMatchObject({
			state: "variant",
			props: { headline: "Ship sooner", cta: "Start free", price: "$9" },
			specHash: hashOf(old),
		});
		// Migrated to props the schema refuses: the control.
		expect(shown(variantValue({ title: "x".repeat(90), cta: "Start free" }, { v: 1 })).state).toBe(
			"invalid",
		);
		// A newer version than the slot's is never migrated.
		const NoMigrate = defineSlotDefinition({ key: "hero", version: 2, schema: heroSchema });
		expect(resolveSlot(NoMigrate, viewOf("old", old), CODE).state).toBe("invalid");
	});

	it("shows the control where the schema validates asynchronously, which a render cannot wait for", () => {
		const asyncSlot = defineSlotDefinition({
			key: "hero",
			version: 2,
			schema: heroSchema.refine(async () => true),
		});
		const value = { ...BOLD, schema: schemaHashOf(asyncSlot) };
		expect(resolveSlot(asyncSlot, viewOf("bold", value), CODE)).toMatchObject({
			state: "invalid",
			reason: "the schema validates asynchronously",
			exposed: false,
		});
	});

	it("is none where no experiment of the view names the slot", () => {
		expect(
			resolveSlot(Hero.slot, { experiments: { other: { variant: "b", value: "b" } } }, CODE),
		).toEqual({
			slot: "hero",
			props: CODE,
			state: "none",
			exposed: false,
		});
		expect(resolveSlot(Hero.slot, null, CODE).state).toBe("none");
	});

	it("reads a visitor's snapshot as well as a view", () => {
		expect(resolveSlot(Hero.slot, head("bold", BOLD), CODE)).toMatchObject({
			state: "variant",
			flag: "hero-slot",
		});
	});
});

describe("a slot in React", () => {
	beforeEach(() => {
		forgetExposures();
		container = document.createElement("div");
		document.body.append(container);
	});
	afterEach(async () => {
		await act(async () => root?.unmount());
		root = undefined;
		container.remove();
		delete window.__PLOVENT_BOOTSTRAP__;
	});

	it("hydrates a variant's props rendered on the server with no mismatch, and reports it with $slot and $slot_spec_hash", async () => {
		window.__PLOVENT_BOOTSTRAP__ = head("bold", BOLD);
		const { client, shown } = clientReporting();
		const { html, parsed, problems } = await serveAndHydrate(viewOf("bold", BOLD), client);
		expect(html).toContain("Ship faster");
		expect(html).toContain("Book a demo $9");
		expect(problems).toEqual([]);
		expect(container.innerHTML).toBe(parsed);
		expect(shown).toEqual([
			{
				key: "hero-slot",
				properties: {
					$feature_flag_bootstrapped_response: BOLD,
					$used_bootstrap_value: true,
					$feature_flag_feed_version: "feed-1",
					$slot: "hero",
					$slot_spec_hash: hashOf(BOLD),
				},
			},
		]);
	});

	it("reports the control's exposure with its own spec hash", async () => {
		window.__PLOVENT_BOOTSTRAP__ = head("control", CONTROL);
		const { client, shown } = clientReporting();
		const { html, problems } = await serveAndHydrate(viewOf("control", CONTROL), client);
		expect(html).toContain("<h1>Ship</h1>");
		expect(problems).toEqual([]);
		expect(shown.map((one) => one.properties.$slot_spec_hash)).toEqual([hashOf(CONTROL)]);
	});

	it("shows the code's props for a variant that does not pass the schema, hydrates them alike, and reports nothing", async () => {
		const bad = variantValue({ headline: "x".repeat(81), cta: "Start free" });
		window.__PLOVENT_BOOTSTRAP__ = head("bold", bad);
		const { client, shown } = clientReporting();
		const { html, parsed, problems } = await serveAndHydrate(viewOf("bold", bad), client);
		expect(html).toContain("<h1>Ship</h1>");
		expect(problems).toEqual([]);
		expect(container.innerHTML).toBe(parsed);
		expect(shown).toEqual([]);
	});

	it("shows the code's props and reports nothing where the view has no experiment on the slot", async () => {
		const { client, shown } = clientReporting();
		const { html } = await serveAndHydrate({ experiments: {} }, client);
		expect(html).toContain("<h1>Ship</h1>");
		expect(shown).toEqual([]);
	});
});
