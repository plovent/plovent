/**
 * Graduating a flag (API.md §5.54, the internal plan's B8): once an
 * experiment's winner is shipped and has soaked a week with its guardrails
 * on, the agent makes the winner the code's own in a pull request; once a
 * deploy without the flag is seen, the flag is marked graduated and keeps
 * answering the winner for stale clients; once no client has asked for it
 * in 30 days, it is archived: turned off and kept, never deleted.
 *
 * - `GET /v0/flags/{key}/graduation`: the plan. Its checks, where the
 *   deployed build reads it, whether a deploy without it is seen, the
 *   evidence (its verdict's lift and interval, guardrails, calls these 7
 *   days), a brief, and the pull request's body to paste.
 * - `POST /v0/flags/{key}/graduation`: `mark` it graduated, or `archive` it.
 *   A limited credential does either only as the rules allow; `override`,
 *   past them, is a person's.
 * - `GET /v0/stale_flags`: flags giving one answer, unchanged for 30 days.
 * - `POST /v0/code_references`, `GET /v0/code_references`: each production
 *   build's manifest of the flag keys its source reads, as `@plovent/vite`
 *   sends it with the slot catalogue (§5.52), and what it says per flag.
 */

import {
	type ActivityNote,
	ARCHIVE_GRACE_DAYS,
	ASSET_ID,
	type CodeManifest,
	experimentOfFlag,
	type FlagReferences,
	type FlagStore,
	graduationChecks,
	namedImages,
	type Observed,
	observedDeploy,
	readManifest,
	referencesOf,
	ruleOf,
	slotOfRule,
	STALE_DAYS,
	staleFlags,
	type StoredExperiment,
	type StoredFlag,
	type StoredGraduation,
	type StoredManifest,
} from "@plovent/flags";
import * as v from "valibot";
import { ApiError, conflict, json, notConfigured, notFound } from "./errors.ts";
import { problemOf } from "./issues.ts";
import { GraduationRequest } from "./graduationschema.ts";
import { readQuestion, type WholeQuestion } from "./question.ts";
import { apiUrl } from "./slotassets.ts";
import { problemsError } from "./slots.ts";
import { iso } from "./time.ts";

type Json = Record<string, unknown>;

const DAY_MS = 86_400_000;
/** The days of calls a plan reads, as the evidence a pull request carries. */
const RECENT_DAYS = 7;

export interface GraduationAsked {
	store: FlagStore;
	/** The flag's key, from the path. */
	key: string;
	now: number;
	/** Who asks: a token's id, or `admin`. */
	by: string;
	/** Whether the project's limits hold the caller (`isLimited`). */
	limited: boolean;
	/** What a graduation's own record is written with (`noteOf`). */
	note: () => ActivityNote;
	/** Drops the flags' copies evaluation reads, after an archive turns one off. */
	forget: () => Promise<void>;
	/** A question asked as `/v0/query` asks it, where the caller may (`query:read`). */
	ask?: (question: WholeQuestion) => Promise<unknown>;
	/** An experiment's results, as `GET /v0/experiments/{id}/results` answers them. */
	results?: (id: number) => Promise<Json>;
	/** The project's public token, which an image's address on the deployment carries (B5). */
	token?: string | null;
}

/** Why something needs a person: a limited credential asked past the rules. */
const heldForPerson = (detail: string) =>
	new ApiError(403, { type: "permission_denied", code: "agent_graduation_held", detail });

/** A refusal of what is there, with the checks that hold it. */
const held = (detail: string, extra: Json) =>
	new ApiError(409, { type: "invalid_request", code: "graduation_held", detail, extra });

function keeps(store: FlagStore) {
	if (!store.codeManifests || !store.putCodeManifest) {
		throw notConfigured("this deployment keeps no code references");
	}
	return store as Required<
		Pick<FlagStore, "codeManifests" | "putCodeManifest" | "flagGraduations" | "putFlagGraduation">
	> &
		FlagStore;
}

const releaseName = (release: CodeManifest["release"]) =>
	release ? `${release.name}@${release.version}` : null;

const manifestJson = (one: Pick<StoredManifest, "id" | "uploaded_at" | "release">) => ({
	id: one.id,
	uploaded_at: iso(one.uploaded_at),
	release: one.release,
});

const referencesJson = (refs: FlagReferences) => ({
	manifest: refs.manifest ? manifestJson(refs.manifest) : null,
	references: refs.references,
	extinct: refs.extinct
		? { last_seen: manifestJson(refs.extinct.last_seen), gone: manifestJson(refs.extinct.gone) }
		: null,
});

const observedJson = (observed: Observed) => ({ ...observed, at: iso(observed.at) });

export const graduationJson = (one: StoredGraduation) => ({
	...one,
	graduated_at: iso(one.graduated_at),
	observed: observedJson(one.observed),
	archive_after: iso(one.archive_after),
	archived_at: one.archived_at === null ? null : iso(one.archived_at),
});

// ---------------------------------------------------------------------------
// Code references.

/**
 * `POST /v0/code_references`: a build's manifest, checked strictly and kept
 * as the latest; with the flags the build before read and this one does not.
 */
export async function uploadCodeReferences(
	store: FlagStore,
	body: unknown,
	by: string,
	now: number,
): Promise<Response> {
	const keep = keeps(store);
	const read = readManifest(body);
	if ("problems" in read) throw problemsError(read.problems);
	const [before] = await keep.codeManifests();
	const stored = await keep.putCodeManifest({
		...read.manifest,
		uploaded_at: now,
		uploaded_by: by,
	});
	const reads = (one: CodeManifest) =>
		new Set(one.references.filter((ref) => ref.kind !== "defineSlot").map((ref) => ref.key));
	const now_ = reads(stored);
	const extinct = before ? [...reads(before)].filter((key) => !now_.has(key)).sort() : [];
	return json({
		manifest: {
			...manifestJson(stored),
			build_id: stored.build_id,
			references: stored.references.length,
			flags: now_.size,
		},
		extinct,
	});
}

/** `GET /v0/code_references`: where the latest build reads each flag, and the flags gone from it. */
export async function codeReferences(store: FlagStore, url: URL): Promise<Response> {
	const manifests = store.codeManifests ? await store.codeManifests() : [];
	const only = url.searchParams.get("flag");
	const keys = new Set<string>();
	for (const one of manifests)
		for (const ref of one.references) if (ref.kind !== "defineSlot") keys.add(ref.key);
	if (only !== null) {
		keys.clear();
		keys.add(only);
	}
	const latest = manifests[0];
	return json({
		manifest: latest
			? { ...manifestJson(latest), build_id: latest.build_id, references: latest.references.length }
			: null,
		flags: [...keys].sort().map((key) => {
			const refs = referencesOf(manifests, key);
			const { references, extinct } = referencesJson(refs);
			return { key, references, extinct };
		}),
	});
}

// ---------------------------------------------------------------------------
// The plan.

/** What `$feature_flag_called` of a flag counts in a window: every call, and each value's. */
export type FlagCalls = { total: number; by_value: Record<string, number> } | { error: Json };

/** The question that counts a flag's calls in a window, by the value each answered. */
export function flagCallsQuestion(key: string, from: number, to: number): WholeQuestion {
	return readQuestion({
		kind: "trend",
		window: { from: new Date(from).toISOString(), to: new Date(to).toISOString() },
		interval: "total",
		series: [
			{
				event: "$feature_flag_called",
				filters: [{ type: "event", key: "$feature_flag", operator: "exact", value: key }],
			},
		],
		breakdowns: [{ type: "event", property: "$feature_flag_response" }],
		breakdown_limit: 25,
	}) as WholeQuestion;
}

type TrendRows = { breakdown?: (string | null)[] | null; other?: boolean; total?: number }[];

/** A flag's calls, read; their error in their place where they could not be. */
async function callsOf(a: GraduationAsked, key: string, from: number): Promise<FlagCalls> {
	if (!a.ask) {
		return {
			error: {
				code: "permission_denied",
				detail: "A flag's calls are read from the project's events, which needs `query:read`.",
			},
		};
	}
	try {
		const answer = (await a.ask(flagCallsQuestion(key, from, a.now))) as {
			results?: { series?: TrendRows };
		};
		const by_value: Record<string, number> = {};
		let total = 0;
		for (const row of answer.results?.series ?? []) {
			const count = row.total ?? 0;
			total += count;
			const value = row.other ? "(other)" : String(row.breakdown?.[0] ?? "(none)");
			by_value[value] = (by_value[value] ?? 0) + count;
		}
		return { total, by_value };
	} catch (error) {
		return {
			error:
				error instanceof ApiError
					? (error.body as unknown as Json)
					: { code: "internal", detail: "the flag's calls could not be read" },
		};
	}
}

interface Read {
	flag: StoredFlag;
	flags: StoredFlag[];
	experiment: StoredExperiment | null;
	manifests: StoredManifest[];
	graduation: StoredGraduation | null;
	pending: number;
	watch: Parameters<typeof graduationChecks>[0]["watch"];
	catalogue: { uploaded_at: number; release: CodeManifest["release"] } | null;
}

/** Everything a plan and a graduation read of the project: the flag, its experiment, its references. */
async function readAll(a: GraduationAsked): Promise<Read> {
	const { flags } = await a.store.list();
	const flag = flags.find((one) => one.key === a.key && !one.deleted);
	if (!flag) throw notFound(`there is no flag with the key ${a.key}`);
	const { experiments } = await a.store.experiments({ op: "list" });
	const experiment = experimentOfFlag(flag, experiments);
	const status = experiment
		? await a.store.guardrails?.({
				op: "status",
				scope: "Experiment",
				item_id: String(experiment.id),
			})
		: undefined;
	const requests = a.store.requests
		? await a.store.requests({
				op: "list",
				query: { status: "pending", scope: "FeatureFlag", item_id: String(flag.id), limit: 100 },
				now: a.now,
			})
		: { requests: [] };
	const catalogue = a.store.slotCatalogue ? await a.store.slotCatalogue() : null;
	const graduated = a.store.flagGraduations ? await a.store.flagGraduations() : [];
	return {
		flag,
		flags,
		experiment,
		manifests: a.store.codeManifests ? await a.store.codeManifests() : [],
		graduation: graduated.find((one) => one.key === flag.key && one.flag_id === flag.id) ?? null,
		pending: requests.requests.length,
		watch: status?.watch ?? null,
		catalogue: catalogue
			? { uploaded_at: catalogue.uploaded_at, release: catalogue.release }
			: null,
	};
}

/** What a plan works out from what it read. */
function planOf(a: GraduationAsked, read: Read) {
	const { flag, experiment } = read;
	const checked = graduationChecks({
		flag,
		flags: read.flags,
		experiment,
		watch: read.watch,
		pending: read.pending,
		now: a.now,
	});
	const rule = experiment ? ruleOf(experiment, flag) : undefined;
	const slot = rule ? slotOfRule(rule) : null;
	const refs = referencesOf(read.manifests, flag.key, slot);
	const seen = observedDeploy(refs, checked.soak_ends_at, slot ? read.catalogue : null);
	const winner = rule?.variants.find((one) => one.key === checked.variant);
	const props =
		slot && winner && typeof winner.value === "object" && winner.value !== null
			? (((winner.value as Json).props as Json | undefined) ?? null)
			: null;
	return { checked, rule, slot, refs, seen, props };
}

const percent = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)}%`;

/** The verdict's standing of the winner, read from its results' answer. */
function standingOf(results: Json | null, variant: string | null) {
	const verdict = results?.verdict as Json | null | undefined;
	if (!verdict) return null;
	const variants = (verdict.variants as Json[] | undefined) ?? [];
	const won = variants.find((one) => one.key === variant) ?? null;
	return {
		decision: verdict.decision ?? null,
		metric: verdict.metric ?? null,
		difference: verdict.difference ?? "relative",
		variant,
		delta: (won?.delta as number | null | undefined) ?? null,
		interval: (won?.interval as [number, number] | null | undefined) ?? null,
		exposures: (won?.exposures as number | undefined) ?? null,
		harmed: verdict.harmed ?? [],
	};
}

/**
 * `GET /v0/flags/{key}/graduation`: whether the flag may graduate, and how.
 * The evidence is read where the caller may read events, else said
 * unread; the plan stands either way.
 */
export async function graduationPlan(a: GraduationAsked): Promise<Response> {
	const read = await readAll(a);
	const { flag, experiment } = read;
	const { checked, slot, refs, seen, props } = planOf(a, read);
	let results: Json | null = null;
	let resultsError: Json | null = null;
	if (experiment && experiment.start_date !== null && a.results && a.ask) {
		try {
			results = await a.results(experiment.id);
		} catch (error) {
			resultsError =
				error instanceof ApiError
					? (error.body as unknown as Json)
					: { code: "internal", detail: "its results could not be read" };
		}
	}
	const standing = standingOf(results, checked.variant);
	const calls = await callsOf(a, flag.key, a.now - RECENT_DAYS * DAY_MS);
	const guardrailCheck = checked.checks.find((one) => one.id === "guardrails");
	const evidence = {
		verdict: standing ?? (resultsError ? { error: resultsError } : null),
		guardrails: guardrailCheck?.detail ?? null,
		calls_7d: calls,
	};
	const pull = pullRequest(flag, experiment, checked, standing, calls, refs, slot);
	// The winner's images (B5), each to copy into the repository with its alt text.
	const images = slot ? imagesOfWinner(checked.value, props, a.token ?? null) : [];
	return json({
		key: flag.key,
		version: flag.version,
		value: checked.value,
		variant: checked.variant,
		props,
		eligible: checked.eligible,
		checks: checked.checks,
		soak_ends_at: iso(checked.soak_ends_at),
		experiment: experiment
			? {
					id: experiment.id,
					name: experiment.name,
					type: experiment.type,
					slot,
					end_date: experiment.end_date === null ? null : iso(experiment.end_date),
					soak: experiment.soak
						? {
								variant: experiment.soak.variant,
								started_at: iso(experiment.soak.started_at),
								ends_at: iso(experiment.soak.ends_at),
							}
						: null,
				}
			: null,
		code_references: referencesJson(refs),
		observed: "observed" in seen ? observedJson(seen.observed) : null,
		unseen: "unseen" in seen ? seen.unseen : null,
		holdout: "none",
		evidence,
		assets: images,
		brief: briefOf(flag, checked, refs, slot, images),
		pull_request: pull,
		graduation: read.graduation ? graduationJson(read.graduation) : null,
	});
}

/** An image the winner's props name, to copy into the repository. */
interface WinnerImage {
	id: string;
	w: number | null;
	h: number | null;
	alt: string | null;
	/** Where the deployment serves it, with the project's token. */
	url: string;
}

/** The images a winning slot variant names: its `assets`, with each one's alt text from its props. */
function imagesOfWinner(value: unknown, props: Json | null, token: string | null): WinnerImage[] {
	const named = new Map(namedImages(props).map((one) => [one.id, one.alt]));
	const listed = Array.isArray((value as Json | null)?.assets)
		? ((value as Json).assets as unknown[])
		: [];
	const images = new Map<string, WinnerImage>();
	for (const asset of listed) {
		if (typeof asset !== "object" || asset === null) continue;
		const { id, w, h } = asset as Json;
		if (typeof id !== "string" || !ASSET_ID.test(id) || images.has(id)) continue;
		images.set(id, {
			id,
			w: typeof w === "number" ? w : null,
			h: typeof h === "number" ? h : null,
			alt: named.get(id) ?? null,
			url: apiUrl(id, token),
		});
	}
	for (const [id, alt] of named) {
		if (!images.has(id)) images.set(id, { id, w: null, h: null, alt, url: apiUrl(id, token) });
	}
	return [...images.values()];
}

/** The steps an agent takes, in order, from the plan. */
function briefOf(
	flag: StoredFlag,
	checked: ReturnType<typeof graduationChecks>,
	refs: FlagReferences,
	slot: string | null,
	images: readonly WinnerImage[] = [],
): string[] {
	const failing = checked.checks.filter((one) => one.status === "fail");
	if (failing.length > 0) {
		return [
			`Not yet: ${failing.map((one) => one.detail).join(" ")}`,
			"Ask for the plan again once that changes; never change the flag to make it pass.",
		];
	}
	const value = JSON.stringify(checked.value);
	const reads = refs.references.filter((one) => one.kind !== "defineSlot");
	const where = (list: typeof refs.references) =>
		list.map((one) => `${one.file}:${one.line} (${one.kind})`).join(", ");
	const declared = refs.references.filter((one) => one.kind === "defineSlot");
	const edit = slot
		? `Make the winner's props (\`props\`) the slot \`${slot}\`'s own: its \`Default\`'s props${declared.length > 0 ? ` where it is declared, ${where(declared)}` : ""}, as typed by its schema; the slot stays, and its \`version\` stays unless its schema changes. ${images.length > 0 ? "" : " Copy any asset the props name into the repository."}`
		: reads.length > 0
			? `At each place the code reads it, ${where(reads)}, keep the branch for ${value}${checked.variant ? ` (\`${checked.variant}\`)` : ""} as the code's own: \`useVariant\`/\`getVariant\`/\`plovent.variant\` read as that value, \`<Experiment>\` replaced by that variant's children.`
			: `No build kept reads \`${flag.key}\` by key: search the code for it (a server SDK's call, an \`isFeatureEnabled\`), and keep the branch for ${value} as the code's own.`;
	// A slot's images live on the deployment until the code holds them: the repository is the source.
	const copy =
		images.length > 0
			? [
					`Copy each image the winner names (\`assets\`) into the repository, where the site keeps its own (\`public/\`, or imported by the module): ${images.map((one) => `\`${one.id}\` from ${one.url}${one.alt ? `, alt "${one.alt}"` : ""}`).join("; ")}. In the \`Default\`'s props, name each by \`src\` (the file's URL in the site) in place of \`id\`, keeping its \`w\`, \`h\` and \`alt\` as they are: the alt text says what it shows, and the size keeps its box. Commit the files with the change.`,
				]
			: [];
	return [
		`Read the flag again (the \`flag\` tool) before you edit: at version ${flag.version} it gives everyone ${value}. Changed since, stop and ask for the plan again.`,
		edit,
		...copy,
		"Delete the other branches, and code only they reached. Keep a helper other code still calls, and name each one you kept in the pull request.",
		"Run the tests and the build.",
		"Read the flag again before you push: changed since, stop.",
		"Open the pull request with `pull_request.title` and `pull_request.body` as given: they carry the evidence.",
		`Once it is merged and deployed, mark it graduated (the \`graduation\` tool, \`action: "mark"\`): allowed once Plovent sees a build without it. It keeps answering ${value} for stale clients; archive it (\`action: "archive"\`) once no client asked for it in ${ARCHIVE_GRACE_DAYS} days.`,
	];
}

/** The pull request's title and body: the evidence, for the person who reviews it. */
function pullRequest(
	flag: StoredFlag,
	experiment: StoredExperiment | null,
	checked: ReturnType<typeof graduationChecks>,
	standing: ReturnType<typeof standingOf>,
	calls: FlagCalls,
	refs: FlagReferences,
	slot: string | null,
): { title: string; body: string } {
	const value = JSON.stringify(checked.value);
	const what = checked.variant ? `\`${checked.variant}\`` : value;
	const title = slot
		? `Graduate ${flag.key}: make ${what} the slot ${slot}'s default`
		: `Graduate ${flag.key}: keep ${what}, remove the flag's branches`;
	const lines: string[] = [];
	if (experiment) {
		const ran =
			experiment.start_date !== null
				? ` ran ${iso(experiment.start_date).slice(0, 10)} to ${experiment.end_date === null ? "now" : iso(experiment.end_date).slice(0, 10)}`
				: "";
		lines.push(`Experiment ${experiment.id}, "${experiment.name}",${ran}.`);
	}
	if (standing && standing.delta !== null) {
		const metric = (standing.metric as Json | null)?.name ?? "its primary metric";
		const relative = standing.difference === "relative";
		const show = (x: number) => (relative ? percent(x) : x.toFixed(4));
		const interval = standing.interval
			? ` (interval ${show(standing.interval[0])} to ${show(standing.interval[1])})`
			: "";
		lines.push(
			`- **Lift:** ${what} on ${String(metric)}: ${show(standing.delta)}${interval}${standing.exposures !== null ? `, ${standing.exposures} exposed` : ""}; verdict \`${String(standing.decision)}\`.`,
		);
		const harmed = standing.harmed as Json[];
		if (harmed.length > 0)
			lines.push(
				`- **Harmed:** ${harmed.map((one) => `${String(one.name)} (${String(one.variant)})`).join(", ")}.`,
			);
	} else if (experiment) {
		lines.push("- **Lift:** its results could not be read here; see the experiment's verdict.");
	} else {
		lines.push(
			`- **Why:** it has given everyone ${value} unchanged since ${iso(flag.updated_at).slice(0, 10)}.`,
		);
	}
	const guardrails = checked.checks.find((one) => one.id === "guardrails");
	const soak = checked.checks.find((one) => one.id === "soak");
	lines.push(`- **Guardrails:** ${guardrails?.detail ?? "none"} ${soak?.detail ?? ""}`.trimEnd());
	lines.push(
		"error" in calls
			? `- **Calls, last ${RECENT_DAYS} days:** not read (${String(calls.error.detail ?? calls.error.code)}).`
			: `- **Calls, last ${RECENT_DAYS} days:** ${calls.total}${
					Object.keys(calls.by_value).length > 0
						? ` (${Object.entries(calls.by_value)
								.map(([key, n]) => `${key}: ${n}`)
								.join(", ")})`
						: ""
				}.`,
	);
	lines.push("- **Holdout:** none (no global holdout).");
	const reads = refs.references.filter((one) => one.kind !== "defineSlot");
	if (reads.length > 0)
		lines.push(
			`- **Code read it at:** ${reads.map((one) => `\`${one.file}:${one.line}\``).join(", ")}${refs.manifest ? ` (${releaseName(refs.manifest.release) ?? "the latest build"})` : ""}.`,
		);
	lines.push(
		"",
		`After this deploys, Plovent sees the build no longer reads \`${flag.key}\`, and the flag is marked graduated; it answers ${value} to stale clients until it is archived, ${ARCHIVE_GRACE_DAYS} days with no calls later, never deleted.`,
		"",
		"Helpers kept: (name each, or say none)",
	);
	return { title, body: lines.join("\n") };
}

// ---------------------------------------------------------------------------
// Marking and archiving.

/** `POST /v0/flags/{key}/graduation`: `mark` it graduated, or `archive` it. */
export async function graduateFlag(a: GraduationAsked, body: unknown): Promise<Response> {
	const parsed = v.safeParse(GraduationRequest, body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "a graduation");
	const { action, override = false, reason } = parsed.output;
	const store = keeps(a.store);
	if (override && a.limited) {
		throw heldForPerson(
			`Only a person ${action === "mark" ? "marks a flag graduated before a deploy without it is seen" : "archives a flag inside its grace, or while clients may still ask for it"}: ask one.`,
		);
	}
	const read = await readAll(a);
	const { flag } = read;
	if (action === "mark") {
		if (read.graduation) {
			throw conflict(
				`The flag ${flag.key} was marked graduated at ${iso(read.graduation.graduated_at)}.`,
			);
		}
		const { checked, seen } = planOf(a, read);
		const failing = checked.checks.filter((one) => one.status === "fail");
		if (failing.length > 0 && !override) {
			throw held(`It cannot graduate yet: ${failing.map((one) => one.detail).join(" ")}`, {
				checks: checked.checks,
			});
		}
		if ("unseen" in seen && !override) {
			throw held(`No deploy without it is seen: ${seen.unseen}`, { checks: checked.checks });
		}
		const observed: Observed =
			"observed" in seen
				? seen.observed
				: {
						how: "override",
						at: a.now,
						detail: reason ?? "A person said the deploy without it is out.",
					};
		const graduation: StoredGraduation = {
			key: flag.key,
			flag_id: flag.id,
			value: checked.value,
			variant: checked.variant,
			experiment_id: read.experiment?.id ?? null,
			graduated_at: a.now,
			graduated_by: a.by,
			observed,
			archive_after: a.now + ARCHIVE_GRACE_DAYS * DAY_MS,
			archived_at: null,
			archived_by: null,
		};
		await store.putFlagGraduation(graduation);
		const entry = a.store.recordActivity
			? await a.store.recordActivity({
					at: a.now,
					scope: "FeatureFlag",
					item_id: String(flag.id),
					item_key: flag.key,
					activity: "graduated",
					note: { ...a.note(), ...(reason ? { reason } : {}) },
					before: null,
					after: { graduation: graduationJson(graduation) },
					before_version: flag.version,
					after_version: flag.version,
					experiment_id: read.experiment?.id ?? null,
				})
			: null;
		return json({ ...graduationJson(graduation), activity_id: entry?.id ?? null });
	}
	// Archive: once graduated, past its grace, and no client asked for it in it.
	if (!read.graduation) {
		throw conflict(
			`Mark the flag ${flag.key} graduated first: a flag is archived only once graduated.`,
		);
	}
	if (read.graduation.archived_at !== null) {
		throw conflict(
			`The flag ${flag.key} was archived at ${iso(read.graduation.archived_at)}: archived flags are kept, never deleted.`,
		);
	}
	if (!override) {
		if (a.now < read.graduation.archive_after) {
			throw held(
				`It answers stale clients until ${iso(read.graduation.archive_after)}, ${ARCHIVE_GRACE_DAYS} days after its graduation.`,
				{ archive_after: iso(read.graduation.archive_after) },
			);
		}
		const calls = await callsOf(a, flag.key, a.now - ARCHIVE_GRACE_DAYS * DAY_MS);
		if ("error" in calls) {
			throw held(
				`Whether clients still ask for it cannot be read (${String(calls.error.detail ?? calls.error.code)}), so it is not archived.`,
				{ calls: calls.error },
			);
		}
		if (calls.total > 0) {
			throw held(
				`Clients asked for it ${calls.total} times in the last ${ARCHIVE_GRACE_DAYS} days: they would get the off answer. Wait for them to update.`,
				{ calls },
			);
		}
	}
	const written = await a.store.update(flag.key, { active: false }, a.now, {
		note: {
			...a.note(),
			activity: "archived",
			reason:
				reason ??
				`Archived after its graduation: no client asked for it in ${ARCHIVE_GRACE_DAYS} days.`,
		},
		ifVersion: flag.version,
	});
	if (!written) throw notFound(`there is no flag with the key ${flag.key}`);
	if ("refused" in written) {
		throw conflict(
			"detail" in written.refused ? written.refused.detail : "the flag changed: read it again",
		);
	}
	await a.forget();
	const archived: StoredGraduation = { ...read.graduation, archived_at: a.now, archived_by: a.by };
	await store.putFlagGraduation(archived);
	return json(graduationJson(archived));
}

// ---------------------------------------------------------------------------
// Stale flags.

/** `GET /v0/stale_flags`: flags giving one answer, unchanged for 30 days, and those held back. */
export async function listStaleFlags(store: FlagStore, now: number): Promise<Response> {
	const [{ flags }, { experiments }] = await Promise.all([
		store.list(),
		store.experiments({ op: "list" }),
	]);
	const pending = new Map<string, number>();
	if (store.requests) {
		const listed = await store.requests({
			op: "list",
			query: { status: "pending", scope: "FeatureFlag", limit: 1000 },
			now,
		});
		for (const one of listed.requests)
			pending.set(one.item_key, (pending.get(one.item_key) ?? 0) + 1);
	}
	const manifests = store.codeManifests ? await store.codeManifests() : [];
	const graduations = store.flagGraduations ? await store.flagGraduations() : [];
	const { stale, held: kept } = staleFlags({
		flags,
		experiments,
		pending,
		manifests,
		graduations,
		now,
	});
	const latest = manifests[0];
	return json({
		stale_days: STALE_DAYS,
		stale: stale.map((one) => ({ ...one, updated_at: iso(one.updated_at) })),
		held: kept,
		manifest: latest ? manifestJson(latest) : null,
	});
}
