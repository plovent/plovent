/**
 * Graduating a flag (API.md §5.54, the internal plan's B8): what
 * happens to a flag once its experiment is decided, or once it has given
 * one answer long enough to be dead code.
 *
 * - **Code references.** `@plovent/vite` reads every flag key the site's
 *   source names where it reads one (`useVariant`, `getVariant`,
 *   `<Experiment flag>`, `plovent.variant`, and each `defineSlot`'s key),
 *   literal by the `literal-flag-key` lint, and uploads the list with each
 *   production build (`POST /v0/code_references`), each naming its site and
 *   environment and whether every read was named. The project keeps the
 *   last `MANIFESTS_KEPT` production ones; another environment's is checked
 *   against its site's latest and not kept. A flag read in an earlier
 *   production build of a site and in no site's latest is **extinct**: the
 *   deploy that removed it has been seen. Never while a site's latest could
 *   not name a read (`complete`, `unresolved`).
 * - **One answer.** A flag gives one answer when every rule anyone reaches
 *   gives the same value (`answersOf`): an experiment shipped at 100%, a
 *   rollout at 100% for everyone, or a flag off.
 * - **Eligibility.** A flag graduates once it gives one answer, its ship's
 *   soak is over with no guardrail breached in it, no flag depends on it and
 *   no change to it waits on a person (`graduationChecks`).
 * - **Observed.** It is marked graduated only once a deploy without it is
 *   seen (`observedDeploy`): its references extinct, or, where none ever
 *   named it, a build uploaded after its soak; or a person says so.
 * - **Stale flags** (`staleFlags`): one answer, unchanged for `STALE_DAYS`,
 *   as Statsig names them; held back where another flag depends on it, a
 *   change waits on a person, or an experiment on it is not done, as
 *   PostHog's cleanup skill refuses those.
 *
 * Pure: the store keeps the manifests and graduations (`graduationrows.ts`),
 * the API reads them.
 */

import type { ConfigProblem } from "./config.ts";
import { dependenciesOf } from "./config.ts";
import { canonical } from "./experimentquestions.ts";
import { isRunning, isStopped, ruleOf, SOAK_DAYS, type StoredExperiment } from "./experiments.ts";
import { type GlobalHoldoutSettings, holdoutHoldOf } from "./globalholdout.ts";
import type { StoredFlag } from "./store.ts";
import type { FlagValue } from "./types.ts";

const DAY_MS = 86_400_000;

/** Days a flag gives one answer, unchanged, before it is stale: Statsig's 30. */
export const STALE_DAYS = 30;
/** Days a graduated flag is served for stale clients before it may be archived. */
export const ARCHIVE_GRACE_DAYS = 30;
/** The code-reference manifests a project keeps, the newest first. */
export const MANIFESTS_KEPT = 20;
/** The references one manifest holds at most. */
export const MAX_REFERENCES = 5000;

/** How a site's source reads a flag, as the build found it. */
export const REFERENCE_KINDS = [
	"useVariant",
	"getVariant",
	"Experiment",
	"variant",
	"defineSlot",
] as const;
export type ReferenceKind = (typeof REFERENCE_KINDS)[number];

/** One place a site's source reads a flag, or declares a slot (`defineSlot`, whose key is the slot's). */
export interface CodeReference {
	key: string;
	kind: ReferenceKind;
	/** The module, from the Vite root, with `/`. */
	file: string;
	/** Its line, from 1. */
	line: number;
}

/** `plovent/code-references.json`: what a build's source reads. */
export interface CodeManifest {
	format: 1;
	build_id: string;
	release: { name: string; version: string; commit?: string } | null;
	/**
	 * The site the build is of (the Vite root's package name, unless told): a
	 * flag is extinct only as one site's builds compare. Null from a plugin
	 * before it said, and then counted as no site's production.
	 */
	site?: string | null;
	/**
	 * The build's environment: `production` alone counts toward a graduation;
	 * `preview`, `development` (a build outside CI), or another named. Null
	 * from a plugin before it said.
	 */
	environment?: string | null;
	/** Whether every read of a flag in the source was named: false where `unresolved` is not 0. */
	complete?: boolean;
	/** Reads the build could not name: a key not a literal, a module it could not parse or read. */
	unresolved?: number;
	references: CodeReference[];
}

/** The environment whose builds a graduation counts. */
export const PRODUCTION = "production";

/** Whether a manifest is a production build's, counted toward a graduation. */
export const isProductionManifest = (one: Pick<CodeManifest, "environment">) =>
	one.environment === PRODUCTION;

/** Whether a manifest named every read: said so, and none unresolved. */
export const isCompleteManifest = (one: Pick<CodeManifest, "complete" | "unresolved">) =>
	one.complete === true && (one.unresolved ?? 0) === 0;

/** The site a manifest is of: its own, else its release's name, else none. */
export const siteOfManifest = (one: Pick<CodeManifest, "site" | "release">) =>
	one.site ?? one.release?.name ?? "";

/**
 * Each site's production manifests, the newest first, by site: what a flag's
 * references and extinction are read from.
 */
export function productionBySite(
	manifests: readonly StoredManifest[],
): Map<string, StoredManifest[]> {
	const sites = new Map<string, StoredManifest[]>();
	for (const one of manifests) {
		if (!isProductionManifest(one)) continue;
		const site = siteOfManifest(one);
		const list = sites.get(site) ?? [];
		list.push(one);
		sites.set(site, list);
	}
	return sites;
}

export interface StoredManifest extends CodeManifest {
	id: number;
	uploaded_at: number;
	/** The token that uploaded it. */
	uploaded_by: string;
}

/** A flag marked graduated: what it answers stale clients, and how its deploy was seen. */
export interface StoredGraduation {
	key: string;
	/** The flag's id, so a flag made again under the key is not taken for it. */
	flag_id: number;
	/** What it gives everyone, and stale clients until it is archived. */
	value: FlagValue | null;
	/** The variant shipped, where an experiment decided it. */
	variant: string | null;
	experiment_id: number | null;
	graduated_at: number;
	graduated_by: string;
	observed: Observed;
	/** When it may be archived, where no client has asked for it in `ARCHIVE_GRACE_DAYS`. */
	archive_after: number;
	archived_at: number | null;
	archived_by: string | null;
}

/** How a deploy without the flag was seen. */
export interface Observed {
	/** `extinct`: references gone; `deployed`: a build after its soak, none ever naming it; `override`: a person's word. */
	how: "extinct" | "deployed" | "override";
	at: number;
	detail: string;
}

// ---------------------------------------------------------------------------
// The manifest.

const KEY_MAX = 400;
const FILE_MAX = 1024;

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** A build's manifest as sent, read strictly: its problems, each at its field. */
export function readManifest(
	body: unknown,
): { manifest: CodeManifest } | { problems: ConfigProblem[] } {
	const problems: ConfigProblem[] = [];
	const problem = (attr: string, detail: string, code: ConfigProblem["code"] = "invalid") =>
		problems.push({ code, attr, detail });
	if (!isObject(body)) return { problems: [{ code: "invalid", attr: "", detail: "An object." }] };
	for (const field of Object.keys(body)) {
		if (
			![
				"format",
				"build_id",
				"release",
				"site",
				"environment",
				"complete",
				"unresolved",
				"references",
			].includes(field)
		)
			problem(field, "Not a field of a code-reference manifest.", "unknown_field");
	}
	const text = (value: unknown, max: number) =>
		value === undefined ||
		value === null ||
		(typeof value === "string" && value !== "" && value.length <= max);
	if (!text(body.site, 200))
		problem("site", "The site the build is of: 1 to 200 characters, or null.");
	if (!text(body.environment, 50))
		problem("environment", "The build's environment, `production` or another: 1 to 50 characters.");
	if (body.complete !== undefined && typeof body.complete !== "boolean")
		problem("complete", "Whether every read was named: a boolean.");
	if (
		body.unresolved !== undefined &&
		!(Number.isInteger(body.unresolved) && (body.unresolved as number) >= 0)
	)
		problem("unresolved", "The reads the build could not name: an integer from 0.");
	if (body.format !== 1) problem("format", "The manifest's format: 1.");
	if (typeof body.build_id !== "string" || body.build_id === "" || body.build_id.length > 200)
		problem("build_id", "The build's id: a string of 1 to 200 characters.");
	const release = body.release;
	if (
		release !== null &&
		!(
			isObject(release) &&
			typeof release.name === "string" &&
			typeof release.version === "string" &&
			(release.commit === undefined || typeof release.commit === "string")
		)
	)
		problem("release", "`{name, version, commit?}`, or null.");
	if (!Array.isArray(body.references)) {
		problem("references", "A list.", "required");
	} else if (body.references.length > MAX_REFERENCES) {
		problem("references", `At most ${MAX_REFERENCES}.`);
	} else {
		for (const [i, one] of body.references.entries()) {
			const at = `references[${i}]`;
			if (!isObject(one)) {
				problem(at, "`{key, kind, file, line}`.");
				continue;
			}
			if (typeof one.key !== "string" || one.key === "" || one.key.length > KEY_MAX)
				problem(`${at}.key`, `A flag's key: 1 to ${KEY_MAX} characters.`);
			if (!REFERENCE_KINDS.includes(one.kind as ReferenceKind))
				problem(`${at}.kind`, `One of ${REFERENCE_KINDS.join(", ")}.`);
			if (typeof one.file !== "string" || one.file === "" || one.file.length > FILE_MAX)
				problem(`${at}.file`, `The module, from the Vite root: 1 to ${FILE_MAX} characters.`);
			if (!Number.isInteger(one.line) || (one.line as number) < 1)
				problem(`${at}.line`, "Its line, from 1.");
			if (problems.length >= 20) break;
		}
	}
	if (problems.length > 0) return { problems };
	const references = (body.references as CodeReference[]).map((one) => ({
		key: one.key,
		kind: one.kind,
		file: one.file,
		line: one.line,
	}));
	return {
		manifest: {
			format: 1,
			build_id: body.build_id as string,
			release: release === null ? null : structuredClone(release as CodeManifest["release"]),
			site: (body.site as string | null | undefined) ?? null,
			environment: (body.environment as string | null | undefined) ?? null,
			// A plugin that does not say is not taken to have named every read.
			complete: body.complete === true,
			unresolved: (body.unresolved as number | undefined) ?? 0,
			references,
		},
	};
}

/** A manifest as a flag's references name it. */
export interface ManifestSeen {
	id: number;
	uploaded_at: number;
	release: CodeManifest["release"];
	site: string;
}

/** Where a flag stands in the manifests: read now, or gone, and since which build. */
export interface FlagReferences {
	/**
	 * Its reads by key in each site's latest production build; a slot flag's
	 * slot declaration besides.
	 */
	references: Array<CodeReference & { site: string }>;
	/** The latest production manifest of any site: none before the first. */
	manifest: ManifestSeen | null;
	/**
	 * Read by key in an earlier production build of a site and in no site's
	 * latest: that site's build that last read it, and its first without it.
	 * Never while a site's latest is incomplete.
	 */
	extinct: { last_seen: ManifestSeen; gone: ManifestSeen } | null;
	/** Each site whose latest production build could not name every read: no extinction is judged. */
	incomplete: Array<{ site: string; manifest: ManifestSeen; unresolved: number }>;
}

const manifestOf = (one: StoredManifest): ManifestSeen => ({
	id: one.id,
	uploaded_at: one.uploaded_at,
	release: one.release,
	site: siteOfManifest(one),
});

/** Whether a reference reads the flag by its key: a slot's declaration does not. */
const readsFlag = (one: CodeReference, key: string) => one.key === key && one.kind !== "defineSlot";

/**
 * A flag's references in the manifests kept, the newest first, read only
 * from production builds and each site's apart: each site's latest reads of
 * it, its slot's declaration where it renders one, and whether an earlier
 * build of a site read it that no site's latest does. A build of another
 * environment, or of another site, never makes it extinct.
 */
export function referencesOf(
	manifests: readonly StoredManifest[],
	key: string,
	slot: string | null = null,
): FlagReferences {
	const sites = productionBySite(manifests);
	const references: FlagReferences["references"] = [];
	const incomplete: FlagReferences["incomplete"] = [];
	let newest: StoredManifest | null = null;
	for (const [site, kept] of sites) {
		const latest = kept[0] as StoredManifest;
		if (!newest || latest.uploaded_at > newest.uploaded_at) newest = latest;
		for (const one of latest.references) {
			if (readsFlag(one, key) || (slot !== null && one.kind === "defineSlot" && one.key === slot))
				references.push({ ...one, site });
		}
		if (!isCompleteManifest(latest))
			incomplete.push({ site, manifest: manifestOf(latest), unresolved: latest.unresolved ?? 0 });
	}
	let extinct: FlagReferences["extinct"] = null;
	if (incomplete.length === 0 && !references.some((one) => readsFlag(one, key))) {
		for (const kept of sites.values()) {
			let gone = kept[0] as StoredManifest;
			for (const one of kept.slice(1)) {
				if (one.references.some((ref) => readsFlag(ref, key))) {
					const found = { last_seen: manifestOf(one), gone: manifestOf(gone) };
					if (!extinct || found.gone.uploaded_at > extinct.gone.uploaded_at) extinct = found;
					break;
				}
				gone = one;
			}
		}
	}
	return {
		references,
		manifest: newest ? manifestOf(newest) : null,
		extinct,
		incomplete,
	};
}

/** How many places each flag is read in each site's latest production build, by key. */
export function referenceCounts(manifests: readonly StoredManifest[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const kept of productionBySite(manifests).values()) {
		for (const one of kept[0]?.references ?? []) {
			if (one.kind === "defineSlot") continue;
			counts.set(one.key, (counts.get(one.key) ?? 0) + 1);
		}
	}
	return counts;
}

// ---------------------------------------------------------------------------
// One answer.

/**
 * Every value a flag can give, the default where a rule or the end leaves
 * it, null the caller's own default: one only where everyone gets the same.
 * A flag off gives `false`. A bot's and a cookieless visitor's control while
 * an experiment runs are not counted: a running experiment gives several.
 */
export function answersOf(flag: Pick<StoredFlag, "active" | "filters">): Array<FlagValue | null> {
	if (!flag.active) return [false];
	const config = flag.filters;
	const found = new Map<string, FlagValue | null>();
	const add = (value: FlagValue | null) => found.set(canonical(value), value);
	const fallback = config.default_value;
	let reached = true;
	for (const rule of config.rules) {
		// Those it does not target go on to the next rule.
		let onward = rule.targeting.properties.length > 0;
		const miss = () => {
			if (rule.rule_type !== "targeted_release" && rule.rollout_percentage < 100) {
				if (rule.on_rollout_miss === "continue") onward = true;
				else add(fallback);
			}
		};
		if (rule.rule_type === "targeted_release") {
			add(rule.value);
		} else if (rule.rule_type === "percentage_rollout") {
			if (rule.rollout_percentage > 0) add(rule.value);
			miss();
		} else if (rule.paused) {
			add(fallback);
		} else {
			const held = rule.holdout?.exclusion_percentage ?? 0;
			if (held > 0) add(fallback);
			if (held < 100 && rule.rollout_percentage > 0) {
				for (const variant of rule.variants) if (variant.weight > 0) add(variant.value);
			}
			miss();
		}
		if (!onward) {
			reached = false;
			break;
		}
	}
	if (reached) add(fallback);
	return [...found.values()];
}

/** Why a flag gives one answer: off, every rule reached giving one value, or no rule reached. */
export type OneAnswerWhy = "off" | "rolled_out" | "default";

/** The one value a flag gives everyone, and why; null where it gives several. */
export function oneAnswerOf(
	flag: Pick<StoredFlag, "active" | "filters">,
): { value: FlagValue | null; why: OneAnswerWhy } | null {
	const answers = answersOf(flag);
	if (answers.length !== 1) return null;
	const value = answers[0] as FlagValue | null;
	if (!flag.active) return { value, why: "off" };
	const decided =
		flag.filters.rules.length > 0 && canonical(value) !== canonical(flag.filters.default_value);
	return { value, why: decided ? "rolled_out" : "default" };
}

// ---------------------------------------------------------------------------
// Eligibility.

/** The flags that read this one in their conditions, by key: they would break with it. */
export function dependentsOf(
	flag: Pick<StoredFlag, "id" | "key">,
	flags: readonly StoredFlag[],
): string[] {
	return flags
		.filter(
			(other) =>
				other.key !== flag.key &&
				!other.deleted &&
				dependenciesOf(other.filters).some((ref) => ref === flag.key || ref === String(flag.id)),
		)
		.map((other) => other.key)
		.sort();
}

/**
 * The experiment that decides a flag's graduation: one not deleted on it,
 * the latest shipped or launched; a draft only where none was launched, as
 * a draft made since, with no run and no watch, decides nothing of what the
 * flag serves.
 */
export function experimentOfFlag(
	flag: Pick<StoredFlag, "id">,
	experiments: readonly StoredExperiment[],
): StoredExperiment | null {
	const on = experiments.filter((one) => !one.deleted && one.feature_flag_id === flag.id);
	const launched = on.filter((one) => one.start_date !== null);
	const at = (one: StoredExperiment) =>
		Math.max(one.soak?.started_at ?? 0, one.end_date ?? 0, one.start_date ?? 0, one.created_at);
	return (launched.length > 0 ? launched : on).sort((a, b) => at(b) - at(a))[0] ?? null;
}

/**
 * When a flag's soak ends: its ship's, a week after the flag's last change
 * where it changed since the ship (an edit starts the soak again), or a week
 * after an old ship or its last change.
 */
export function soakEndOf(flag: StoredFlag, experiment: StoredExperiment | null): number {
	if (experiment?.soak) {
		return flag.updated_at > experiment.soak.started_at
			? Math.max(experiment.soak.ends_at, flag.updated_at + SOAK_DAYS * DAY_MS)
			: experiment.soak.ends_at;
	}
	if (experiment && isStopped(experiment))
		return (experiment.end_date as number) + SOAK_DAYS * DAY_MS;
	return flag.updated_at + SOAK_DAYS * DAY_MS;
}

export type CheckStatus = "pass" | "warn" | "fail";

/** One thing a graduation waits on: `fail` holds it, `warn` is said. */
export interface GraduationCheck {
	id: "one_answer" | "soak" | "guardrails" | "dependents" | "pending_changes" | "holdout";
	status: CheckStatus;
	detail: string;
}

/** What a soak's watch says, as the guardrails keep it. */
export interface SoakWatch {
	phase?: "run" | "soak";
	status: string;
	soak_breached?: { at: number; guardrails: string[] };
	reason: string | null;
}

export interface GraduationInput {
	flag: StoredFlag;
	/** Every flag not deleted. */
	flags: readonly StoredFlag[];
	experiment: StoredExperiment | null;
	/** Its experiment's guardrail watch, where one was kept. */
	watch: SoakWatch | null;
	/** Change requests on it waiting on a person. */
	pending: number;
	/**
	 * What the project's global holdout holds of it (`holdoutHoldOf`, API.md
	 * §5.55): its round's held people are shown its experiment's control
	 * until the round ends. Absent or null where it holds nothing of it.
	 */
	holdout?: GlobalHoldoutHold | null;
	now: number;
}

/** What the global holdout holds of a flag: whom, until when. */
export type GlobalHoldoutHold = NonNullable<ReturnType<typeof holdoutHoldOf>>;

/** The global holdout's check of a graduation (API.md §5.55), and the plan's word of it. */
export function holdoutHoldDetail(hold: GlobalHoldoutHold): string {
	return `Round ${hold.round} of the global holdout holds it: its ${hold.size}% held people are shown \`${hold.control}\` in place of the winner until ${day(hold.until)}, when the round ends and releases them. Its code keeps the flag and that held path until then; graduating now would show them the winner and spoil the round's read. It graduates once the round rotates, or a person rotates it early, or marks it with \`override\`.`;
}

const day = (at: number) => new Date(at).toISOString().slice(0, 10);

/** Whether a flag may graduate: each check, and the value it would graduate with. */
export function graduationChecks(input: GraduationInput): {
	value: FlagValue | null;
	variant: string | null;
	checks: GraduationCheck[];
	eligible: boolean;
	soak_ends_at: number;
} {
	const { flag, experiment, watch, now } = input;
	const checks: GraduationCheck[] = [];
	const answers = answersOf(flag);
	const one = answers.length === 1;
	const rule = experiment ? ruleOf(experiment, flag) : undefined;
	// A ship graduates only while the flag still serves what was shipped and soaked: on, and its value.
	const soak = experiment?.soak;
	const soaked = soak ? rule?.variants.find((v) => v.key === soak.variant) : undefined;
	const servesSoak =
		soak !== undefined &&
		flag.active &&
		one &&
		soaked !== undefined &&
		canonical(answers[0] as FlagValue | null) === canonical(soaked.value);
	const variant = soak
		? servesSoak
			? soak.variant
			: null
		: one && rule
			? (rule.variants.find((v) => v.weight === 100)?.key ?? null)
			: null;
	checks.push(
		!one
			? {
					id: "one_answer",
					status: "fail",
					detail: `It gives ${answers.length} answers${experiment && isRunning(experiment) ? ": its experiment runs" : ""}: ship one variant (ship_variant) or roll one value out to everyone first.`,
				}
			: soak && !servesSoak
				? {
						id: "one_answer",
						status: "fail",
						detail: !flag.active
							? `It is off, giving everyone false, not \`${soak.variant}\`, which its experiment shipped and soaked: graduating would lock in what was never soaked. Ship again, or turn it on as shipped.`
							: `It gives everyone ${JSON.stringify(answers[0])}, not \`${soak.variant}\`${soaked ? ` (${JSON.stringify(soaked.value)})` : ""}, which its experiment shipped and soaked: it changed since. Ship again, or put it back as shipped.`,
					}
				: {
						id: "one_answer",
						status: "pass",
						detail: `It gives everyone ${JSON.stringify(answers[0])}.`,
					},
	);
	const soakEnds = soakEndOf(flag, experiment);
	checks.push(
		now >= soakEnds
			? {
					id: "soak",
					status: "pass",
					detail: experiment?.soak
						? `Its soak of \`${experiment.soak.variant}\` ran ${day(experiment.soak.started_at)} to ${day(soakEnds)}.`
						: `Unchanged for ${SOAK_DAYS} days and more, since ${day(soakEnds - SOAK_DAYS * DAY_MS)}.`,
				}
			: {
					id: "soak",
					status: "fail",
					detail: `It soaks until ${new Date(soakEnds).toISOString()}: ${SOAK_DAYS} days after its ${soak && flag.updated_at > soak.started_at ? "last change, which came after its ship" : experiment?.soak || (experiment && isStopped(experiment)) ? "ship" : "last change"}, guardrails on.`,
				},
	);
	if (watch?.soak_breached) {
		checks.push({
			id: "guardrails",
			status: "fail",
			detail: `${watch.soak_breached.guardrails.join(", ")} breached in its soak, at ${new Date(watch.soak_breached.at).toISOString()}: a person decides whether it graduates.`,
		});
	} else if (experiment && (!watch || watch.phase !== "soak" || watch.status === "stopped")) {
		checks.push({
			id: "guardrails",
			status: "warn",
			detail:
				watch?.phase === "soak" && watch.reason
					? `No guardrail breached, but nothing watched its soak: ${watch.reason}`
					: "No guardrail breached; its soak was not watched (shipped before soaks were, or its guardrails off).",
		});
	} else {
		checks.push({
			id: "guardrails",
			status: "pass",
			detail: experiment ? "No guardrail breached in its soak." : "A plain flag: no soak watch.",
		});
	}
	const dependents = dependentsOf(flag, input.flags);
	checks.push(
		dependents.length > 0
			? {
					id: "dependents",
					status: "fail",
					detail: `${dependents.map((key) => `\`${key}\``).join(", ")} read it in their conditions: change them first.`,
				}
			: { id: "dependents", status: "pass", detail: "No flag reads it." },
	);
	checks.push(
		input.pending > 0
			? {
					id: "pending_changes",
					status: "fail",
					detail: `${input.pending} change ${input.pending === 1 ? "request waits" : "requests wait"} on a person: decide ${input.pending === 1 ? "it" : "them"} first.`,
				}
			: { id: "pending_changes", status: "pass", detail: "No change waits on a person." },
	);
	const held = rule?.holdout?.exclusion_percentage ?? 0;
	checks.push(
		input.holdout
			? { id: "holdout", status: "fail", detail: holdoutHoldDetail(input.holdout) }
			: held > 0
				? {
						id: "holdout",
						status: "warn",
						detail: `The global holdout holds none of it; its experiment's holdout keeps ${held}% on the default, whom graduating gives the winner too.`,
					}
				: {
						id: "holdout",
						status: "pass",
						detail: "No round of a global holdout holds it.",
					},
	);
	return {
		value: one ? (answers[0] as FlagValue | null) : null,
		variant,
		checks,
		eligible: checks.every((check) => check.status !== "fail"),
		soak_ends_at: soakEnds,
	};
}

/**
 * Whether a deploy without the flag has been seen: its references extinct;
 * or, where no production build kept named it, a production build uploaded
 * after its soak. Never while a site's latest production build could not
 * name every read. Null with why where none is seen.
 */
export function observedDeploy(
	refs: FlagReferences,
	soakEndsAt: number,
): { observed: Observed } | { unseen: string } {
	const reads = refs.references.filter((one) => one.kind !== "defineSlot");
	const release = (r: CodeManifest["release"]) => (r ? `${r.name}@${r.version}` : "a build");
	if (reads.length > 0) {
		const where = reads
			.slice(0, 5)
			.map((one) => `${one.file}:${one.line}`)
			.join(", ");
		return {
			unseen: `The deployed build (${release(refs.manifest?.release ?? null)}) still reads it: ${where}${reads.length > 5 ? `, and ${reads.length - 5} more` : ""}. Merge and deploy the pull request that removes them.`,
		};
	}
	if (refs.incomplete.length > 0) {
		const named = refs.incomplete
			.map(
				(one) =>
					`${one.site || "a site"}'s (${release(one.manifest.release)}, ${one.unresolved} ${one.unresolved === 1 ? "read" : "reads"} unnamed)`,
			)
			.join(", ");
		return {
			unseen: `The latest production build could not name every read of a flag: ${named}, so whether one still reads it is not known. Write each flag key as a string literal (the \`literal-flag-key\` lint finds each, and the build says where), deploy, or a person marks it with \`override\`.`,
		};
	}
	if (refs.extinct) {
		return {
			observed: {
				how: "extinct",
				at: refs.extinct.gone.uploaded_at,
				detail: `Read by ${release(refs.extinct.last_seen.release)}, and by no production build of ${refs.extinct.gone.site || "its site"} since ${release(refs.extinct.gone.release)}.`,
			},
		};
	}
	const latest = refs.manifest;
	if (latest && latest.uploaded_at > soakEndsAt) {
		return {
			observed: {
				how: "deployed",
				at: latest.uploaded_at,
				detail: `${release(latest.release)}, a production build, was uploaded after its soak, and no production build kept reads it by key.`,
			},
		};
	}
	return {
		unseen: latest
			? `No production build has been uploaded since its soak ended (the last, ${release(latest.release)}, at ${new Date(latest.uploaded_at).toISOString()}): deploy the pull request first.`
			: "No production build has sent its code references (`@plovent/vite` sends them with each build, and only a production one's count): deploy with it, or a person marks it with `override`.",
	};
}

// ---------------------------------------------------------------------------
// Stale flags.

export interface StaleFlag {
	key: string;
	value: FlagValue | null;
	why: OneAnswerWhy;
	updated_at: number;
	/** Days since it last changed. */
	unchanged_days: number;
	/** Places the latest build reads it; null before any build sent its references. */
	code_references: number | null;
	graduated: boolean;
}

export interface HeldFlag {
	key: string;
	why: "dependents" | "pending_changes" | "changed_recently" | "experiment" | "global_holdout";
	detail: string;
}

export interface StaleInput {
	flags: readonly StoredFlag[];
	experiments: readonly StoredExperiment[];
	/** Change requests waiting on a person, by flag key. */
	pending: ReadonlyMap<string, number>;
	manifests: readonly StoredManifest[];
	graduations: readonly StoredGraduation[];
	/** The project's global holdout, which holds a flag shipped in its running round (API.md §5.55). */
	holdout?: GlobalHoldoutSettings | null;
	now: number;
}

/**
 * Flags that give one answer and have not changed in `STALE_DAYS`, the
 * longest unchanged first; and those that give one answer but are held
 * back, each with why. Archived graduations are neither.
 */
export function staleFlags(input: StaleInput): { stale: StaleFlag[]; held: HeldFlag[] } {
	const live = input.flags.filter((flag) => !flag.deleted);
	const counts = input.manifests.length > 0 ? referenceCounts(input.manifests) : null;
	const graduated = new Map(input.graduations.map((one) => [one.key, one]));
	const stale: StaleFlag[] = [];
	const held: HeldFlag[] = [];
	for (const flag of live) {
		const kept = graduated.get(flag.key);
		if (kept?.flag_id === flag.id && kept.archived_at !== null) continue;
		const one = oneAnswerOf(flag);
		if (!one) continue;
		const dependents = dependentsOf(flag, live);
		const pending = input.pending.get(flag.key) ?? 0;
		const experiment = input.experiments.find(
			(e) =>
				!e.deleted &&
				e.feature_flag_id === flag.id &&
				(!isStopped(e) || (e.soak !== undefined && e.soak.ends_at > input.now)),
		);
		const days = Math.floor((input.now - flag.updated_at) / DAY_MS);
		const holding = holdoutHoldOf(input.holdout ?? null, flag, input.experiments, input.now);
		if (dependents.length > 0) {
			held.push({ key: flag.key, why: "dependents", detail: `Read by ${dependents.join(", ")}.` });
		} else if (pending > 0) {
			held.push({
				key: flag.key,
				why: "pending_changes",
				detail: `${pending} change ${pending === 1 ? "request waits" : "requests wait"} on a person.`,
			});
		} else if (experiment) {
			held.push({
				key: flag.key,
				why: "experiment",
				detail: isStopped(experiment)
					? `Its ship soaks until ${new Date((experiment.soak as { ends_at: number }).ends_at).toISOString()}.`
					: `Experiment ${experiment.id} on it is not ended.`,
			});
		} else if (holding) {
			held.push({ key: flag.key, why: "global_holdout", detail: holdoutHoldDetail(holding) });
		} else if (days < STALE_DAYS) {
			held.push({
				key: flag.key,
				why: "changed_recently",
				detail: `Changed ${days} ${days === 1 ? "day" : "days"} ago, at ${new Date(flag.updated_at).toISOString()}.`,
			});
		} else {
			stale.push({
				key: flag.key,
				value: one.value,
				why: one.why,
				updated_at: flag.updated_at,
				unchanged_days: days,
				code_references: counts ? (counts.get(flag.key) ?? 0) : null,
				graduated: kept?.flag_id === flag.id,
			});
		}
	}
	stale.sort((a, b) => a.updated_at - b.updated_at || a.key.localeCompare(b.key));
	held.sort((a, b) => a.key.localeCompare(b.key));
	return { stale, held };
}
