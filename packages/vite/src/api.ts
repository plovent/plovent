/**
 * The build's slot catalogue and its live variants, at Plovent's own paths
 * (`/v0/slots…`, API.md §5.52), over the same calls as its releases and
 * symbol sets (`@plovent/cli`).
 */

import { call, type Deployment, DeploymentError, refused } from "@plovent/cli";

const SLOTS = "/v0/slots";

/** The deployment's answer to a catalogue: kept, with what it migrated and what was forced. */
export interface CatalogueAccepted {
	slots: number;
	migrated: unknown[];
	forced: unknown[];
}

/**
 * The deployment refused the catalogue in words (409, live variants it
 * would leave behind; 400, one it cannot read): a build fails with them.
 */
export class CatalogueRefused extends Error {
	override readonly name = "CatalogueRefused";
	readonly status: number;
	readonly code: string | undefined;
	readonly extra: unknown;
	constructor(message: string, status: number, code?: string, extra?: unknown) {
		super(message);
		this.status = status;
		this.code = code;
		this.extra = extra;
	}
}

/**
 * The build's slot catalogue to the deployment (`POST /v0/slots/catalogue`,
 * `release:write`, a build's and never an agent's), which compares it with the project's live slot
 * experiments before keeping it. `force` keeps it however they compare.
 */
export async function uploadSlotCatalogue(
	deployment: Deployment,
	catalogue: object,
	force: boolean,
): Promise<CatalogueAccepted> {
	const path = `${SLOTS}/catalogue`;
	const answer = await call(deployment, "POST", path, {
		...catalogue,
		...(force ? { force } : {}),
	});
	if (answer.status === 200 || answer.status === 201) {
		const kept = answer.json.catalogue as { slots?: unknown } | undefined;
		return {
			// A count, as the deployment's summary gives it; a list, counted.
			slots:
				typeof kept?.slots === "number"
					? kept.slots
					: Array.isArray(kept?.slots)
						? kept.slots.length
						: 0,
			migrated: Array.isArray(answer.json.migrated) ? answer.json.migrated : [],
			forced: Array.isArray(answer.json.forced) ? answer.json.forced : [],
		};
	}
	if (answer.status === 409 || answer.status === 400) {
		const code = typeof answer.json.code === "string" ? answer.json.code : undefined;
		const detail =
			typeof answer.json.detail === "string"
				? answer.json.detail
				: `POST ${path} answered ${answer.status}${code ? ` ${code}` : ""}`;
		throw new CatalogueRefused(detail, answer.status, code, answer.json.extra);
	}
	const code = typeof answer.json.code === "string" ? answer.json.code : undefined;
	const hint =
		answer.status === 401
			? " (is the token right, and still valid?)"
			: answer.status === 403
				? " (does the token hold release:write, the `build` template's, for this project?)"
				: "";
	throw new DeploymentError(
		`POST ${path} answered ${answer.status}${code ? ` ${code}` : ""}${hint}`,
		answer.status,
		code,
	);
}

/** How many slots the deployment's catalogue holds now; undefined where it cannot be asked. */
export async function deployedSlotCount(deployment: Deployment): Promise<number | undefined> {
	try {
		const answer = await call(deployment, "GET", SLOTS);
		if (answer.status !== 200 || !Array.isArray(answer.json.slots)) return undefined;
		return answer.json.slots.length;
	} catch {
		return undefined;
	}
}

/** A live slot variant, as a build renders a prerendered page's fragment for it. */
export interface LiveSlotVariant {
	readonly slot: string;
	readonly flag: string;
	readonly variant: string;
	readonly value: unknown;
}

/** A slot experiment's control's variant key: always `control`, the baseline (API.md §5.52). */
const SLOT_CONTROL = "control";

/**
 * The project's live slot variants, by slot (`GET /v0/slots`, then
 * `GET /v0/slots/{key}` for each slot with any, `experiment:read`, which the
 * `build` template holds): every variant of a slot experiment
 * not ended (a draft's, a running and a paused one's) that renders with the
 * slot as deployed, and its experiment's control, `{ slot }`, once a flag.
 * What a build renders a prerendered page's slots with, ahead of any
 * visitor; and how many slots the deployment's catalogue holds. Throws
 * where the deployment cannot be asked.
 */
export async function liveSlotVariants(
	deployment: Deployment,
): Promise<{ variants: Record<string, LiveSlotVariant[]>; deployed: number }> {
	const listed = await call(deployment, "GET", SLOTS);
	if (listed.status !== 200) throw refused("GET", SLOTS, listed);
	const slots = Array.isArray(listed.json.slots) ? (listed.json.slots as unknown[]) : [];
	const live: Record<string, LiveSlotVariant[]> = {};
	for (const entry of slots) {
		const { key, live_variants: count } = (entry ?? {}) as {
			key?: unknown;
			live_variants?: unknown;
		};
		if (typeof key !== "string" || !(typeof count === "number" && count > 0)) continue;
		const path = `${SLOTS}/${encodeURIComponent(key)}`;
		const answer = await call(deployment, "GET", path);
		if (answer.status !== 200) throw refused("GET", path, answer);
		const variants = Array.isArray(answer.json.variants) ? (answer.json.variants as unknown[]) : [];
		const found: LiveSlotVariant[] = [];
		const flags = new Set<string>();
		for (const one of variants) {
			const { flag, variant, value, renders } = (one ?? {}) as Record<string, unknown>;
			if (typeof flag !== "string" || typeof variant !== "string" || renders === false) continue;
			found.push({ slot: key, flag, variant, value });
			flags.add(flag);
		}
		for (const flag of flags) {
			found.push({ slot: key, flag, variant: SLOT_CONTROL, value: { slot: key } });
		}
		if (found.length > 0) live[key] = found;
	}
	return { variants: live, deployed: slots.length };
}
