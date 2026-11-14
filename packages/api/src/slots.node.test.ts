// Generative Slots' catalogue (API.md §5.52, the internal plan's B1):
// a build's catalogue uploaded, kept and read; a slot experiment's variants'
// values made from their props and checked against it at every write; and
// the deploy check, which refuses a catalogue stranding live variants unless
// forced or migrated.

import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nodeSql } from "../../destinations/src/sql.fixture.ts";
import { type Json, libraryProject } from "./library.fixture.ts";

/** Canonical JSON, written again here: keys sorted, undefined left out. */
const canonical = (value: unknown): string => {
	if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
	if (typeof value === "object" && value !== null) {
		const object = value as Json;
		return `{${Object.keys(object)
			.filter((key) => object[key] !== undefined)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical(object[key])}`)
			.join(",")}}`;
	}
	return JSON.stringify(value ?? null);
};
const sha256 = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");

/** A hero's props as Zod 4 writes them (`z.toJSONSchema(…, { io: "input" })`). */
const HERO_SCHEMA: Json = {
	$schema: "https://json-schema.org/draft/2020-12/schema",
	type: "object",
	properties: {
		headline: { type: "string", maxLength: 80 },
		sub: { type: "string", maxLength: 200 },
		cta: { type: "string", enum: ["Start free", "Book a demo", "See pricing"] },
	},
	required: ["headline", "cta"],
};

const entry = (over: Json = {}): Json => {
	const schema = (over.schema as Json | undefined) ?? HERO_SCHEMA;
	return {
		key: "hero",
		version: 1,
		schema,
		schema_hash: sha256(schema),
		locked: ["price"],
		migrate: false,
		file: "src/components/hero.tsx",
		line: 12,
		routes: ["/"],
		...over,
	};
};

const catalogue = (slots: Json[] = [entry()], more: Json = {}): Json => ({
	format: 1,
	build_id: "build-1",
	release: { name: "site", version: "abc123" },
	slots,
	routes: { "/": slots.map((slot) => slot.key as string) },
	...more,
});

const BOLD = { headline: "Ship on Friday", cta: "Start free" };

function setup() {
	const p = libraryProject(nodeSql());
	const upload = (body: Json) => p.call("POST", "/v0/slots/catalogue", body);
	const slotExperiment = (over: Json = {}) =>
		p.call("POST", "/v0/experiments", {
			name: "Hero copy",
			type: "slot",
			slot: "hero",
			feature_flag_key: "hero-copy",
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "bold", rollout_percentage: 50, props: BOLD },
			],
			...over,
		});
	return { ...p, upload, slotExperiment };
}

/** A project with the hero deployed and a running experiment on it. */
async function running() {
	const p = setup();
	expect((await p.upload(catalogue())).status).toBe(200);
	const made = await p.slotExperiment();
	expect(made.status, JSON.stringify(made.body)).toBe(201);
	const launched = await p.call("POST", `/v0/experiments/${made.body.id}/launch`, {});
	expect(launched.status, JSON.stringify(launched.body)).toBe(200);
	return { ...p, id: made.body.id as number };
}

describe("the slot catalogue", () => {
	it("is uploaded, kept as the deployed one and read", async () => {
		const p = setup();
		expect((await p.call("GET", "/v0/slots")).body).toEqual({
			catalogue: null,
			slots: [],
			routes: {},
		});
		const kept = await p.upload(catalogue());
		expect(kept.status, JSON.stringify(kept.body)).toBe(200);
		expect(kept.body).toMatchObject({
			catalogue: {
				id: 1,
				build_id: "build-1",
				release: { name: "site", version: "abc123" },
				slots: 1,
			},
			migrated: [],
			forced: [],
		});
		const listed = (await p.call("GET", "/v0/slots")).body;
		expect(listed.slots).toEqual([
			{
				key: "hero",
				version: 1,
				schema_hash: sha256(HERO_SCHEMA),
				locked: ["price"],
				migrate: false,
				file: "src/components/hero.tsx",
				line: 12,
				routes: ["/"],
				live_variants: 0,
			},
		]);
		expect(listed.routes).toEqual({ "/": ["hero"] });
		const one = (await p.call("GET", "/v0/slots/hero")).body;
		expect(one.schema).toEqual(HERO_SCHEMA);
		expect(one.control).toEqual({
			value: { slot: "hero" },
			spec_hash: sha256({ slot: "hero" }),
			props: null,
		});
		expect(one).toMatchObject({
			variants: [],
			brand: null,
			// Its evidence is read on asking (§5.56): where, not what.
			evidence: { pages: ["/"], next: { tool: "opportunities", args: { page: "/" } } },
		});
		expect((await p.call("GET", "/v0/slots/footer")).status).toBe(404);
		// The next build's is the deployed one.
		await p.upload(
			catalogue([entry(), entry({ key: "footer", routes: [] })], { build_id: "build-2" }),
		);
		expect((await p.call("GET", "/v0/slots")).body.catalogue).toMatchObject({
			id: 2,
			build_id: "build-2",
			slots: 2,
		});
	});

	it("refuses a catalogue whose schema hash is not its schema's, or that is malformed", async () => {
		const p = setup();
		const wrong = await p.upload(catalogue([entry({ schema_hash: "0".repeat(64) })]));
		expect(wrong.status).toBe(400);
		expect(wrong.body.attr).toBe("slots[0].schema_hash");
		const twice = await p.upload(catalogue([entry(), entry()]));
		expect(twice.status).toBe(400);
		expect(twice.body.attr).toBe("slots[1].key");
		expect((await p.upload({ ...catalogue(), format: 2 })).status).toBe(400);
		const stray = await p.upload(catalogue([entry()], { routes: { "/": ["nope"] } }));
		expect(stray.status).toBe(400);
		expect((await p.call("GET", "/v0/slots")).body.catalogue).toBeNull();
	});

	it("is uploaded by a build's release:write, never an agent's, and read with experiment:read", async () => {
		const p = setup();
		const reader = await p.issue(["experiment:read"]);
		const writer = await p.issue(["experiment:write"]);
		const build = await p.issue(["build"]);
		expect((await p.call("POST", "/v0/slots/catalogue", catalogue(), reader)).status).toBe(403);
		// What every variant is checked against is a build's to say, not an experiment writer's.
		const written = await p.call("POST", "/v0/slots/catalogue", catalogue(), writer);
		expect(written.status).toBe(403);
		expect(written.body).toMatchObject({
			code: "missing_scope",
			extra: { scope: "release:write" },
		});
		expect((await p.call("POST", "/v0/slots/catalogue", catalogue(), build)).status).toBe(200);
		// The build's code references alike: what a flag's graduation reads, never an agent's to write.
		const manifest = {
			format: 1,
			build_id: "build-1",
			release: { name: "site", version: "1" },
			site: "site",
			environment: "production",
			complete: true,
			unresolved: 0,
			references: [],
		};
		expect((await p.call("POST", "/v0/code_references", manifest, writer)).status).toBe(403);
		expect((await p.call("POST", "/v0/code_references", manifest, build)).status).toBe(200);
		// A limited credential holds it by name alone: everything, limited, is not a build.
		const everything = await p.call("POST", "/v0/tokens", {
			label: "all, limited",
			scopes: ["*"],
			full_access: false,
		});
		expect(everything.status, JSON.stringify(everything.body)).toBe(201);
		const limited = await p.call(
			"POST",
			"/v0/slots/catalogue",
			catalogue(),
			everything.body.token as string,
		);
		expect(limited.status).toBe(403);
		expect(limited.body).toMatchObject({ code: "missing_scope" });
		// Nor is the agent's template ever issued with it.
		const agent = await p.call("POST", "/v0/tokens", {
			label: "agent",
			scopes: ["agent", "release:write"],
		});
		expect(agent.status).toBe(400);
		expect((await p.call("GET", "/v0/slots", undefined, reader)).status).toBe(200);
		expect((await p.call("GET", "/v0/slots/hero", undefined, reader)).status).toBe(200);
		const other = await p.issue(["error_tracking:write"]);
		expect((await p.call("POST", "/v0/slots/catalogue", catalogue(), other)).status).toBe(403);
	});
});

describe("a slot experiment", () => {
	it("makes its own flag, its control the code's and each test variant's value its props", async () => {
		const p = setup();
		await p.upload(catalogue());
		const made = await p.slotExperiment();
		expect(made.status, JSON.stringify(made.body)).toBe(201);
		expect(made.body).toMatchObject({ type: "slot", slot: "hero" });
		const flag = (await p.call("GET", "/v0/flags/hero-copy")).body;
		const filters = flag.filters as Json;
		expect(filters.return_type).toBe("object");
		const rule = (filters.rules as Json[])[0] as Json;
		expect(rule.metadata).toEqual({ slot: "hero" });
		expect(rule.variants).toEqual([
			{ key: "control", weight: 50, value: { slot: "hero" } },
			{
				key: "bold",
				weight: 50,
				value: {
					slot: "hero",
					v: 1,
					schema: sha256(HERO_SCHEMA),
					props: BOLD,
					assets: [],
					brand: null,
					checks: null,
				},
			},
		]);
		// Launched, though its values are objects: told apart by their keys.
		const launched = await p.call("POST", `/v0/experiments/${made.body.id}/launch`, {});
		expect(launched.status, JSON.stringify(launched.body)).toBe(200);
		const slot = (await p.call("GET", "/v0/slots/hero")).body;
		expect(slot.variants).toEqual([
			{
				flag: "hero-copy",
				experiment_id: made.body.id,
				experiment: "Hero copy",
				status: "running",
				variant: "bold",
				value: rule.variants && ((rule.variants as Json[])[1] as Json).value,
				spec_hash: sha256(((rule.variants as Json[])[1] as Json).value),
				renders: true,
				// Not proposed, so no checks (§5.52's gates).
				checks: null,
			},
		]);
		expect((await p.call("GET", "/v0/slots")).body).toMatchObject({
			slots: [{ live_variants: 1 }],
		});
	});

	it("refuses props its slot's schema does not allow, a locked prop, and a value past 8 KB", async () => {
		const p = setup();
		await p.upload(catalogue());
		const variants = (bold: Json) => ({
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "bold", rollout_percentage: 50, ...bold },
			],
		});
		const long = await p.slotExperiment(
			variants({ props: { headline: "x".repeat(81), cta: "Start free" } }),
		);
		expect(long.status).toBe(400);
		expect(long.body.attr).toBe("variants[1].props.headline");
		expect(long.body.detail).toContain("maxLength");
		const unlisted = await p.slotExperiment(
			variants({ props: { headline: "Hi", cta: "Buy now" } }),
		);
		expect(unlisted.status).toBe(400);
		expect(unlisted.body.attr).toBe("variants[1].props.cta");
		const missing = await p.slotExperiment(variants({ props: { headline: "Hi" } }));
		expect(missing.status).toBe(400);
		const locked = await p.slotExperiment(variants({ props: { ...BOLD, price: 5 } }));
		expect(locked.status).toBe(400);
		expect(locked.body.attr).toBe("variants[1].props.price");
		expect(locked.body.detail).toContain("Locked");
		const none = await p.slotExperiment(variants({}));
		expect(none.status).toBe(400);
		expect(none.body.attr).toBe("variants[1].props");
		const controlled = await p.slotExperiment({
			variants: [
				{ key: "control", rollout_percentage: 50, props: BOLD },
				{ key: "bold", rollout_percentage: 50, props: BOLD },
			],
		});
		expect(controlled.status).toBe(400);
		expect(controlled.body.attr).toBe("variants[0].props");
		// 8 KB as canonical JSON, whatever the schema allows.
		await p.upload(
			catalogue([entry({ schema: { type: "object", properties: { body: { type: "string" } } } })]),
		);
		const fits = await p.slotExperiment({
			feature_flag_key: "fits",
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "long", rollout_percentage: 50, props: { body: "x".repeat(7900) } },
			],
		});
		expect(fits.status, JSON.stringify(fits.body)).toBe(201);
		await p.call("DELETE", `/v0/experiments/${fits.body.id}`);
		await p.call("PATCH", `/v0/experiments/${fits.body.id}`, { deleted: true });
		const big = await p.slotExperiment({
			feature_flag_key: "too-big",
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "long", rollout_percentage: 50, props: { body: "x".repeat(8200) } },
			],
		});
		expect(big.status).toBe(400);
		expect(big.body.code).toBe("limit_exceeded");
		expect(big.body.detail).toContain("8192 bytes");
	});

	it("is refused for a slot the deployed catalogue lacks, with no control, or on a slot taken", async () => {
		const p = setup();
		const before = await p.slotExperiment();
		expect(before.status).toBe(400);
		expect(before.body.attr).toBe("slot");
		await p.upload(catalogue());
		const unknown = await p.slotExperiment({ slot: "footer" });
		expect(unknown.status).toBe(400);
		const noControl = await p.slotExperiment({
			variants: [
				{ key: "a", rollout_percentage: 50, props: BOLD },
				{ key: "b", rollout_percentage: 50, props: BOLD },
			],
		});
		expect(noControl.status).toBe(400);
		const noVariants = await p.slotExperiment({ variants: undefined });
		expect(noVariants.status).toBe(400);
		expect(noVariants.body.attr).toBe("variants");
		expect((await p.slotExperiment()).status).toBe(201);
		const again = await p.slotExperiment({ feature_flag_key: "hero-copy-2" });
		expect(again.status).toBe(409);
		expect(again.body.detail).toContain("already has an experiment not ended");
		// A product experiment takes no props.
		const product = await p.call("POST", "/v0/experiments", {
			name: "Plain",
			feature_flag_key: "plain",
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "test", rollout_percentage: 50, props: BOLD },
			],
		});
		expect(product.status).toBe(400);
		expect(product.body.attr).toBe("variants[1].props");
	});

	it("checks a draft's changed variants, and its flag edited directly", async () => {
		const p = setup();
		await p.upload(catalogue());
		const made = await p.slotExperiment();
		const changed = await p.call("PATCH", `/v0/experiments/${made.body.id}`, {
			variants: [
				{ key: "control", rollout_percentage: 34 },
				{ key: "bold", rollout_percentage: 33, props: BOLD },
				{
					key: "calm",
					rollout_percentage: 33,
					props: { headline: "Take your time", cta: "See pricing" },
				},
			],
		});
		expect(changed.status, JSON.stringify(changed.body)).toBe(200);
		const bad = await p.call("PATCH", `/v0/experiments/${made.body.id}`, {
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "calm", rollout_percentage: 50, props: { headline: 7, cta: "See pricing" } },
			],
		});
		expect(bad.status).toBe(400);
		expect(bad.body.attr).toBe("variants[1].props.headline");
		const flag = (await p.call("GET", "/v0/flags/hero-copy")).body;
		const filters = structuredClone(flag.filters) as Json;
		const rule = (filters.rules as Json[])[0] as Json;
		const calm = (rule.variants as Json[])[2] as Json;
		(calm.value as Json).props = { headline: "x".repeat(100), cta: "See pricing" };
		const edited = await p.call("PATCH", "/v0/flags/hero-copy", { filters });
		expect(edited.status).toBe(400);
		expect(edited.body.attr).toBe("filters.rules[0].variants[2].value.props.headline");
		(calm.value as Json).props = { headline: "Calm", cta: "See pricing" };
		expect((await p.call("PATCH", "/v0/flags/hero-copy", { filters })).status).toBe(200);
		// A flag naming a slot directly is refused: a slot's rule is its experiment's, launched by it.
		const direct = await p.call("POST", "/v0/flags", {
			key: "by-hand",
			filters: { ...filters, rules: [{ ...rule, id: undefined, seed: undefined }] },
		});
		expect(direct.status, JSON.stringify(direct.body)).toBe(400);
		expect(direct.body.attr).toBe("filters.rules[0].metadata.slot");
		// Its own rule changed to another's: refused alike.
		const moved = structuredClone(filters);
		((moved.rules as Json[])[0] as Json).experiment_id = 999;
		expect((await p.call("PATCH", "/v0/flags/hero-copy", { filters: moved })).status).toBe(400);
		const written = structuredClone(filters);
		((((written.rules as Json[])[0] as Json).variants as Json[])[0] as Json).value = {
			slot: "hero",
			props: {},
		};
		const wrongControl = await p.call("PATCH", "/v0/flags/hero-copy", { filters: written });
		expect(wrongControl.status).toBe(400);
		expect(wrongControl.body.attr).toBe("filters.rules[0].variants[0].value");
	});
});

describe("the deploy check", () => {
	const changedSchema = {
		...HERO_SCHEMA,
		properties: { ...(HERO_SCHEMA.properties as Json), badge: { type: "string" } },
	};

	it("refuses a schema changed under live variants, in words, until forced", async () => {
		const p = await running();
		const same = await p.upload(catalogue([entry({ schema: changedSchema })]));
		expect(same.status).toBe(409);
		expect(same.body.code).toBe("slot_variants_incompatible");
		expect(same.body.detail).toContain("`hero`'s variant `bold` of the flag `hero-copy`");
		expect(same.body.detail).toContain("the slot's schema changed but not its version");
		expect(same.body.detail).toContain("migrate(vOld, props)");
		expect(same.body.detail).toContain("PLOVENT_SLOTS_FORCE=1");
		expect(same.body.extra).toMatchObject({
			incompatible: [
				{ slot: "hero", flag: "hero-copy", variant: "bold", reason: "schema_changed", v: 1 },
			],
		});
		const bumped = await p.upload(catalogue([entry({ version: 2, schema: changedSchema })]));
		expect(bumped.status).toBe(409);
		expect(bumped.body.extra).toMatchObject({ incompatible: [{ reason: "version_changed" }] });
		const gone = await p.upload(catalogue([entry({ key: "footer" })]));
		expect(gone.status).toBe(409);
		expect(gone.body.extra).toMatchObject({ incompatible: [{ reason: "slot_removed" }] });
		// Nothing kept of what was refused.
		expect((await p.call("GET", "/v0/slots")).body).toMatchObject({ catalogue: { id: 1 } });

		const forced = await p.upload({
			...catalogue([entry({ schema: changedSchema })]),
			force: true,
		});
		expect(forced.status, JSON.stringify(forced.body)).toBe(200);
		expect(forced.body.forced).toMatchObject([
			{ slot: "hero", variant: "bold", reason: "schema_changed" },
		]);
		const slot = (await p.call("GET", "/v0/slots/hero")).body;
		expect(slot.variants).toMatchObject([
			{ variant: "bold", renders: false, reason: "schema_changed" },
		]);
		const warnings = (await p.call("GET", "/v0/ingestion_warnings")).body;
		const said = (warnings.results as Json[]).find(
			(one) => one.type === "slot_variant_incompatible",
		);
		expect(said).toMatchObject({ count: 1 });
		expect(((said as Json).warnings as Json[])[0]?.details).toMatchObject({
			slot: "hero",
			flag: "hero-copy",
			variant: "bold",
			reason: "schema_changed",
			category: "transformation",
			severity: "warning",
		});
		// New variants are written for the slot as deployed now.
		const old = await p.call("PATCH", `/v0/experiments/${p.id}`, {
			variants: [
				{ key: "control", rollout_percentage: 50 },
				{ key: "bold", rollout_percentage: 50, props: { ...BOLD, badge: "New" } },
			],
			update_feature_flag_params: true,
		});
		expect(old.status, JSON.stringify(old.body)).toBe(200);
		expect((await p.call("GET", "/v0/slots/hero")).body.variants).toMatchObject([
			{ renders: true },
		]);
	});

	it("takes a new version whose slot migrates from the variants' own", async () => {
		const p = await running();
		const migrated = await p.upload(
			catalogue([entry({ version: 2, schema: changedSchema, migrate: true })]),
		);
		expect(migrated.status, JSON.stringify(migrated.body)).toBe(200);
		expect(migrated.body.migrated).toMatchObject([{ slot: "hero", variant: "bold", v: 1 }]);
		expect(migrated.body.forced).toEqual([]);
		expect((await p.call("GET", "/v0/slots/hero")).body.variants).toMatchObject([
			{ renders: true, migrated: true },
		]);
		// A migrate never goes backwards: a lower version is incompatible.
		const back = await p.upload(
			catalogue([entry({ version: 1, schema: changedSchema, migrate: true })]),
		);
		expect(back.status).toBe(409);
	});

	it("is not held by a draft or an ended experiment, and an unchanged schema passes", async () => {
		const p = setup();
		await p.upload(catalogue());
		const made = await p.slotExperiment();
		// A draft is checked again at its writes, not at a deploy.
		expect((await p.upload(catalogue([entry({ schema: changedSchema })]))).status).toBe(200);
		await p.upload(catalogue());
		await p.call("POST", `/v0/experiments/${made.body.id}/launch`, {});
		expect((await p.upload(catalogue([entry(), entry({ key: "footer" })]))).status).toBe(200);
		await p.call("POST", `/v0/experiments/${made.body.id}/end`, {});
		expect((await p.upload(catalogue([entry({ key: "footer" })]))).status).toBe(200);
	});
});
