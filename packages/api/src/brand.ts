/**
 * The project's brand pack (API.md §5.53, the internal plan's B4):
 * `plovent/brand.json` from the site's repository, uploaded by `plovent brand
 * push` (`PUT /v0/brand`), kept by the project's flags object versioned by
 * its content hash, and read by the agent that drafts a slot's variants
 * (`GET /v0/brand`, the MCP server's `get_brand`) and by the lints that
 * hold them to it (`@plovent/schema/brand`'s `lintSlotProps`).
 *
 * Writing it needs `project:write`, which the `agent` preset leaves out: the
 * pack is what the gates hold an agent's variants to, so the agent that
 * drafts them never loosens it. Its source is the repository, changed by a
 * reviewed pull request and pushed from CI or by a person.
 */

import type { BrandVersion, FlagStore, StoredBrand } from "@plovent/flags";
import {
	brandHash,
	canonicalJson,
	checkBrand,
	type Finding,
	lintSlotProps,
	type PreparedBrand,
	prepareBrand,
	tokenEnums,
} from "@plovent/schema/brand";
import { ApiError, json, notConfigured, notFound } from "./errors.ts";

/** How many problems a refusal lists. */
const PROBLEMS_SAID = 50;

const HASH = /^[0-9a-f]{64}$/u;

type BrandStore = Required<Pick<FlagStore, "brandPack" | "brandVersions" | "putBrandPack">>;

function brandStore(store: FlagStore): BrandStore {
	if (!store.brandPack || !store.brandVersions || !store.putBrandPack) {
		throw notConfigured("this deployment keeps no brand pack");
	}
	return {
		brandPack: store.brandPack.bind(store),
		brandVersions: store.brandVersions.bind(store),
		putBrandPack: store.putBrandPack.bind(store),
	};
}

/** A kept pack as the API answers it: its version, the pack, its token enums and what it lacks. */
function answerOf(brand: StoredBrand, current: string | null, versions: BrandVersion[]) {
	const { tokens } = checkBrand(brand.pack);
	return {
		hash: brand.hash,
		current: brand.hash === current,
		uploaded_at: new Date(brand.uploaded_at).toISOString(),
		uploaded_by: brand.uploaded_by,
		bytes: brand.bytes,
		pack: brand.pack,
		enums: tokenEnums(tokens),
		warnings: brand.warnings,
		versions: versions.map((version) => ({
			...version,
			uploaded_at: new Date(version.uploaded_at).toISOString(),
		})),
	};
}

/** `GET /v0/brand`: the current pack, or a kept one by `?hash=`. */
export async function readBrand(store: FlagStore, url: URL): Promise<Response> {
	const keep = brandStore(store);
	const hash = url.searchParams.get("hash") ?? undefined;
	if (hash !== undefined && !HASH.test(hash)) {
		throw new ApiError(400, {
			type: "validation_error",
			code: "invalid_value",
			detail: "A brand pack's hash: 64 lower-case hex digits.",
			attr: "hash",
		});
	}
	const [brand, current, versions] = await Promise.all([
		keep.brandPack(hash),
		hash === undefined ? null : keep.brandPack(),
		keep.brandVersions(),
	]);
	if (!brand) {
		throw notFound(
			hash === undefined
				? "no brand pack yet: write plovent/brand.json (the capturing-brand skill) and upload it with `plovent brand push`"
				: `no brand pack \`${hash}\` is kept: the last 20 are`,
		);
	}
	return json(answerOf(brand, (current ?? brand).hash, versions));
}

/**
 * `PUT /v0/brand`: a pack, checked strictly and made the current one; the
 * same pack again changes nothing (`changed: false`), an older one kept is
 * made current again. Refused, 400 `invalid_brand`, with every problem at its
 * JSON Pointer in `extra.problems`.
 */
export async function putBrand(
	store: FlagStore,
	body: unknown,
	by: string,
	now: number,
): Promise<Response> {
	const keep = brandStore(store);
	const checked = checkBrand(body);
	if (!checked.pack) {
		const [first] = checked.problems;
		throw new ApiError(400, {
			type: "validation_error",
			code: "invalid_brand",
			detail: `The brand pack is refused: ${checked.problems
				.slice(0, 5)
				.map((problem) => `${problem.path || "/"} ${problem.message}`)
				.join(
					"; ",
				)}${checked.problems.length > 5 ? `; and ${checked.problems.length - 5} more` : ""}.`,
			...(first ? { attr: first.path } : {}),
			extra: { problems: checked.problems.slice(0, PROBLEMS_SAID) },
		});
	}
	const hash = await brandHash(checked.pack);
	const put = await keep.putBrandPack({
		hash,
		pack: checked.pack,
		bytes: new TextEncoder().encode(canonicalJson(checked.pack)).length,
		uploaded_at: now,
		uploaded_by: by,
		warnings: checked.warnings,
	});
	const versions = await keep.brandVersions();
	return json({ ...answerOf(put.brand, put.brand.hash, versions), changed: put.changed });
}

/** Packs read for lints, by hash: a pack never changes under its hash. */
const prepared = new Map<string, PreparedBrand | null>();

/**
 * A slot variant's props linted against the project's current pack (B3's
 * gate 2, `slotgates.ts`'s `SlotLint`): the findings, and the hash of the
 * pack they were read against, null where the project has none (colours
 * then only warned, nothing banned, links held to the project's hosts).
 */
export async function lintWithBrand(input: {
	props: unknown;
	schema: unknown;
	hosts: readonly string[];
	store: FlagStore;
}): Promise<{ findings: Finding[]; brand: string | null }> {
	const stored = input.store.brandPack ? await input.store.brandPack() : null;
	let brand: PreparedBrand | null = null;
	if (stored) {
		if (!prepared.has(stored.hash)) {
			if (prepared.size >= 8) prepared.delete(prepared.keys().next().value as string);
			prepared.set(stored.hash, prepareBrand(stored.pack));
		}
		brand = prepared.get(stored.hash) ?? null;
	}
	const findings = lintSlotProps({
		props: input.props,
		schema: input.schema,
		brand,
		hosts: input.hosts,
	});
	return { findings, brand: stored?.hash ?? null };
}

/**
 * The current pack as a slot's read gives it (`GET /v0/slots/{key}`, §5.52):
 * its hash, which a variant made now is stamped with, its token enums, and
 * the voice the slot's copy is written in, its own samples among it. Null
 * where the project has none. The whole pack is `GET /v0/brand`.
 */
export async function slotBrand(store: FlagStore, slot: string) {
	const stored = store.brandPack ? await store.brandPack() : null;
	if (!stored) return null;
	const { tokens } = checkBrand(stored.pack);
	const voice = stored.pack.voice ?? {};
	return {
		hash: stored.hash,
		name: stored.pack.name,
		uploaded_at: new Date(stored.uploaded_at).toISOString(),
		enums: tokenEnums(tokens),
		voice: {
			summary: voice.summary ?? null,
			samples: voice.samples?.[slot] ?? [],
			do: voice.do ?? [],
			dont: voice.dont ?? [],
			banned: voice.banned ?? [],
			max_grade: voice.reading_level?.max_grade ?? null,
		},
	};
}

/** The current pack's hash, which a slot variant made without one is stamped with; null for none. */
export async function currentBrandHash(store: FlagStore): Promise<string | null> {
	return store.brandPack ? ((await store.brandPack())?.hash ?? null) : null;
}
