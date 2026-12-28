/**
 * Landing pages made without a merge (API.md §5.68): a person with no access
 * to the site's repository makes a
 * landing page from the site's own section slots, sees it on the site, and
 * asks for it to go live; a person who may decide it publishes it by
 * approving.
 *
 * - **What a page is.** A slug and an ordered list of sections, each a slot
 *   the deployed catalogue says the site's landing route renders
 *   (`/lp/$slug`, `src/pages/lp/[slug].astro`: a route whose last segment
 *   is `$slug` or `[slug]`), with props its schema takes and none of its
 *   locked props. The repository holds every component, style and schema;
 *   a page holds data the schema checks, never markup, script or style.
 * - **Saving** checks before anything is written: the page's own limits
 *   (`@plovent/flags`' `pages.ts`), then each section as a slot variant's
 *   gate 1 checks one (its schema, its locked props, its images), all or
 *   nothing; then gate 2's brand lints on each section, and how near the
 *   page is to the project's other pages (`neardup.ts`), each a check kept
 *   with the version. Agents draft too, with `experiment:write`, where the
 *   project lets agents write (`agent_writes.enabled`); only a person marks
 *   a page indexable.
 * - **Publishing** is a person's approval, always (`submitPage`): a change
 *   request to make a version live, whoever asks, full access too
 *   (`escalate`'s `anyone`), carrying its checks and a preview link. Its
 *   route (`publishPage`) makes the version live only as that approval's
 *   replay, and only over the version that was live when it was asked; a
 *   direct call is asked of a person in the same way. A version with a
 *   failed check is never asked. An older version is put back the same
 *   way: saved from (`from`), then asked.
 * - **The site** reads which version of which slug is live from the pages
 *   index (`GET /v0/pages/local`, as the flags feed is read) and each
 *   version's content by its hash (`GET /v0/pages/local/{hash}`), and
 *   renders it with its own components, each section's props checked again
 *   against the schema the site was built with (`@plovent/vite/pages`).
 */

import {
	type FlagStore,
	mintPagePreview,
	nearDuplicates,
	PAGE_PREVIEW_DEFAULT_SECONDS,
	PAGE_PREVIEW_PARAMETER,
	type PageCheck,
	type PageContent,
	pageContentProblems,
	type PageEntry,
	pageHash,
	type PageIndexEntry,
	type PagePrincipal,
	type PageRefusal,
	type PagesAnswer,
	type PageSection,
	type PageVersion,
	previewKeyFor,
	proseOf,
	slotEntry,
	slotValueOf,
	slotValueProblems,
	type StoredCatalogue,
} from "@plovent/flags";
import { FORM_SECTION } from "@plovent/schema/forms";
import * as v from "valibot";
import { agentWritesOf } from "./agentpolicy.ts";
import { INTENT_HEADER, PolicyRefusal, type Via } from "./agentwrites.ts";
import { type Escalation, escalate } from "./approvals.ts";
import { type Caller, isLimited } from "./auth.ts";
import { slotBrand } from "./brand.ts";
import { ApiError, invalid, json, notConfigured, notFound } from "./errors.ts";
import { FORM_ID } from "./forms.ts";
import type { FormStore, StoredForm } from "./formstore.ts";
import { problemOf } from "./issues.ts";
import {
	PageCreateRequest,
	PagePreviewRequest,
	PagePublishRequest,
	PageSaveRequest,
	PageSubmitRequest,
} from "./pageschema.ts";
import { pageOf } from "./previews.ts";
import { slotExperimentOf } from "./proposals.ts";
import { readQuestion, type WholeQuestion } from "./question.ts";
import { lintChecks, routeMatches, type SlotGateOptions } from "./slotgates.ts";
import { slotFields } from "./slotfields.ts";
import { deployedCatalogue, problemsError } from "./slots.ts";

type Json = Record<string, unknown>;

const iso = (at: number | null | undefined) =>
	typeof at === "number" ? new Date(at).toISOString() : null;

// --- The landing route ---------------------------------------------------------------

/** A landing route: one whose last segment is the slug's parameter, `$slug` or `[slug]`. */
const LANDING_ROUTE = /^((?:\/[^/]+)*)\/(?:\$slug|\[slug\])$/u;

/** The deployed catalogue's landing routes, their prefix, and the section slots they render. */
export interface Landing {
	routes: string[];
	/** The first route's path before its slug (`/lp`); null where there is none. */
	prefix: string | null;
	sections: string[];
}

/** The catalogue's landing routes and their slots. */
export function landingOf(catalogue: Pick<StoredCatalogue, "routes"> | null): Landing {
	const routes = Object.keys(catalogue?.routes ?? {})
		.filter((route) => LANDING_ROUTE.test(route))
		.sort();
	const sections = [...new Set(routes.flatMap((route) => catalogue?.routes[route] ?? []))].sort();
	const first = routes[0];
	return {
		routes,
		prefix: first === undefined ? null : (LANDING_ROUTE.exec(first)?.[1] ?? ""),
		sections,
	};
}

/** Where the site serves a page: its landing route's prefix and its slug. */
const pathOf = (landing: Landing, slug: string) =>
	landing.prefix === null ? null : `${landing.prefix}/${slug}`;

// --- Who writes ----------------------------------------------------------------------

/** Whether the caller is a person signed in to the app, not through an assistant. */
export const isPerson = (caller: Caller, via: Via | undefined): boolean =>
	caller.id.startsWith("oauth:") && via === undefined;

/**
 * The scope a write of a page's draft needs: a person's `slot_draft:write`,
 * the props editor's own, or an agent's `experiment:write`, as its
 * `propose_variant` needs.
 */
export const pageWriteScope = (caller: Caller, via: Via | undefined) =>
	isPerson(caller, via) ? ("slot_draft:write" as const) : ("experiment:write" as const);

/** What every page route is given. */
export interface PagesAsked {
	store: FlagStore;
	forms?: FormStore | undefined;
	project: string;
	caller: Caller;
	via?: Via | undefined;
	now: () => number;
	request: Request;
	url: URL;
	/** The path's `{id}`. */
	id: string;
	/** `AGENT_WRITES=off`. */
	killed: boolean;
	/** The change request this call makes again, where it is an approval's. */
	approval?: { request: number } | undefined;
	/** The brand pack's lints, gate 2 (§5.53), as a slot's proposal runs them. */
	gates: SlotGateOptions;
	/** The project's own hosts (`seocheck.ts`' `ownHosts`): its `site_hosts`, else those configured or learned, never its events'. */
	hosts: () => Promise<Set<string>>;
	previewKey?: (() => Promise<Uint8Array>) | undefined;
	/** Where a person approves a request. */
	page?: ((id: number, project: string) => string) | undefined;
	/** A section's images' assets, as a slot variant lists them (§5.52). */
	assets?: ((slot: string, props: Json) => Promise<unknown[]>) | undefined;
	/** Page views by path these 7 days. */
	traffic?: (() => Promise<Map<string, number>>) | undefined;
	/** How a change request is asked, as every other is. */
	escalation: Omit<
		Escalation,
		"operation" | "store" | "request" | "url" | "id" | "caller" | "via" | "now" | "anyone"
	>;
}

/** The pages store, or 501 where the deployment keeps none. */
function storeOf(
	store: FlagStore,
): (op: Parameters<NonNullable<FlagStore["pages"]>>[0]) => Promise<PagesAnswer> {
	if (!store.pages) throw notConfigured("this deployment keeps no landing pages");
	return store.pages.bind(store);
}

const isRefusal = (answer: PagesAnswer): answer is PageRefusal =>
	answer !== null && !Array.isArray(answer) && "refused" in answer;

/** A store's refusal as the API's. */
function refusedError(answer: PageRefusal): ApiError {
	const status = answer.refused === "not_found" ? 404 : answer.refused === "too_many" ? 429 : 409;
	return new ApiError(status, {
		type: status === 429 ? "throttled_error" : "invalid_request",
		code: `page_${answer.refused}`,
		detail: answer.detail,
	});
}

/**
 * Who writes a draft: a person; or an agent, where the project lets agents
 * write. A page's draft shows no visitor anything, so an agent's is a write
 * the agents' switch allows; making it live is a person's, always.
 */
async function writerOf(a: PagesAsked): Promise<{ by: PagePrincipal; person: boolean }> {
	const person = isPerson(a.caller, a.via);
	if (!person) {
		const settings = agentWritesOf((await a.store.projectSettings()).agent_writes);
		if (a.killed || !settings.enabled) {
			throw new ApiError(403, {
				type: "permission_denied",
				code: "agent_writes_off",
				detail:
					"An agent drafts a landing page only where the project lets agents write (`agent_writes.enabled`, and the deployment's AGENT_WRITES not `off`): a person drafts one in the app.",
			});
		}
	}
	return { by: { id: a.caller.id, label: a.caller.label }, person };
}

async function entryOf(a: PagesAsked): Promise<PageEntry> {
	const found = await storeOf(a.store)({ op: "get", id: a.id });
	if (!found || Array.isArray(found) || !("slug" in found)) {
		throw notFound(`there is no landing page \`${a.id}\``);
	}
	return found as PageEntry;
}

async function versionOf(a: PagesAsked, entry: PageEntry, n: number): Promise<PageVersion> {
	const found = await storeOf(a.store)({ op: "version", id: entry.id, version: n });
	if (!found || Array.isArray(found) || !("hash" in found) || !("content" in found)) {
		throw notFound(`landing page \`${entry.slug}\` keeps no version ${n}`);
	}
	return found as PageVersion;
}

/** Where a page stands. */
export function statusOf(
	entry: PageEntry,
): "draft" | "submitted" | "live" | "changed" | "unpublished" {
	if (entry.request) return "submitted";
	if (entry.live === null) return entry.published_at === null ? "draft" : "unpublished";
	return entry.live === entry.latest ? "live" : "changed";
}

const versionJson = (one: PageVersion) => ({
	version: one.version,
	hash: one.hash,
	content: one.content,
	at: new Date(one.at).toISOString(),
	by: one.by,
	note: one.note,
	checks: one.checks,
	worst: one.worst,
	from: one.from,
});

function pageJson(
	a: Pick<PagesAsked, "page" | "project">,
	entry: PageEntry,
	landing: Landing,
	version?: PageVersion,
) {
	return {
		id: entry.id,
		slug: entry.slug,
		path: pathOf(landing, entry.slug),
		status: statusOf(entry),
		latest: entry.latest,
		live: entry.live,
		live_indexable: entry.live_indexable,
		created_at: new Date(entry.created_at).toISOString(),
		created_by: entry.created_by,
		updated_at: new Date(entry.updated_at).toISOString(),
		updated_by: entry.updated_by,
		published_at: iso(entry.published_at),
		published_by: entry.published_by,
		request: entry.request
			? {
					...entry.request,
					approve_url: a.page ? a.page(entry.request.id, a.project) : null,
				}
			: null,
		...(version ? { version: versionJson(version) } : {}),
	};
}

// --- Checks --------------------------------------------------------------------------

const ORDER = { pass: 0, warn: 1, fail: 2 } as const;
const worstOf = (checks: readonly PageCheck[]): PageCheck["status"] =>
	checks.reduce<PageCheck["status"]>(
		(worst, one) => (ORDER[one.status] > ORDER[worst] ? one.status : worst),
		"pass",
	);

/** A page's text as the near-duplicate check reads it: its title, description and sections' prose. */
export const pageProse = (content: PageContent): string =>
	[content.title, content.description, proseOf(content.sections.map((one) => one.props))].join(" ");

/** The built-in form section can collect answers using plain HTML. */
function embeddable(form: StoredForm | null) {
	return (
		form?.enabled &&
		form.layout &&
		form.turnstile !== "required" &&
		!(form.turnstile === "auto" && typeof form.turnstile_seen_at === "number")
	);
}

async function snapshotForms(a: PagesAsked, sections: PageSection[]): Promise<PageSection[]> {
	return Promise.all(
		sections.map(async (section, index) => {
			if (section.slot !== FORM_SECTION) return section;
			const id = section.props.form;
			const attr = `sections[${index}].props.form`;
			if (
				Object.keys(section.props).some((key) => key !== "form") ||
				typeof id !== "string" ||
				!FORM_ID.test(id)
			)
				throw invalid("invalid_value", "Send one form ID in the section's props.", attr);
			const form = (await a.forms?.getForm(id)) ?? null;
			if (!form?.layout || !embeddable(form))
				throw invalid(
					"invalid_value",
					"Choose an enabled form built in Forms that can be submitted without a Turnstile widget.",
					attr,
				);
			return { slot: FORM_SECTION, props: { form: id, layout: form.layout } };
		}),
	);
}

/** Both submission and approval must still refer to the reviewed form layouts. */
async function checkPublishedForms(a: PagesAsked, version: PageVersion) {
	const { content } = version;
	if (!content.sections.some((section) => section.slot === FORM_SECTION)) return;
	const sections = await snapshotForms(
		a,
		content.sections.map((section) =>
			section.slot === FORM_SECTION
				? { slot: FORM_SECTION, props: { form: section.props.form } }
				: section,
		),
	);
	if (pageHash({ ...content, sections }) !== version.hash)
		throw new ApiError(409, {
			type: "invalid_request",
			code: "page_form_changed",
			detail:
				"An embedded form has changed. Save the page again and review the updated form before publishing.",
		});
}

/**
 * A page's content checked: its shape and every section against its slot,
 * all before anything is written (400 at the first place, every problem in
 * `extra.problems`); then the brand lints and near duplicates, as checks.
 */
async function checked(
	a: PagesAsked,
	content: PageContent,
	self: string | null,
): Promise<{ checks: PageCheck[]; landing: Landing }> {
	const shape = pageContentProblems(content);
	if (shape.length > 0) {
		throw problemsError(
			shape.map((one) => ({ code: "invalid", attr: one.attr, detail: one.detail })),
		);
	}
	const catalogue = await deployedCatalogue(a.store);
	const landing = landingOf(catalogue);
	if (!catalogue || landing.routes.length === 0) {
		throw new ApiError(409, {
			type: "invalid_request",
			code: "no_landing_route",
			detail:
				"The deployed catalogue has no landing route (a route whose last segment is `$slug` or `[slug]`, rendering section slots): a developer installs it once (the `building-landing-pages` skill), and its build's catalogue says which sections a page may hold.",
		});
	}
	const problems: { code: string; attr: string; detail: string }[] = [];
	const entries = [];
	for (const [i, section] of content.sections.entries()) {
		if (section.slot === FORM_SECTION) {
			entries.push(null);
			continue;
		}
		const entry = slotEntry(catalogue, section.slot);
		if (!entry || !landing.sections.includes(section.slot)) {
			problems.push({
				code: "invalid",
				attr: `sections[${i}].slot`,
				detail: `\`${section.slot}\` is no section of the landing route: its sections are ${landing.sections.map((one) => `\`${one}\``).join(", ") || "none"}.`,
			});
			entries.push(null);
			continue;
		}
		const assets = a.assets ? await a.assets(section.slot, section.props) : [];
		const value = slotValueOf(entry, { props: section.props, assets });
		problems.push(...slotValueProblems(value, entry.key, entry, `sections[${i}]`, false));
		entries.push(entry);
	}
	if (problems.length > 0) throw problemsError(problems as never);
	const checks: PageCheck[] = [
		{
			id: "schema",
			name: "Schema and locked props",
			status: "pass",
			detail: "Section data passed validation.",
		},
	];
	let hosts: string[] = [];
	try {
		hosts = [...(await a.hosts())];
	} catch {
		// none, then
	}
	for (const [i, section] of content.sections.entries()) {
		const entry = entries[i];
		if (!entry) continue;
		const lints = await lintChecks(
			{ gates: a.gates, props: section.props, slot: entry, store: a.store },
			hosts,
		);
		for (const one of lints.checks) {
			checks.push({
				id: `sections[${i}].${one.id}`,
				name: `${section.slot}: ${one.name}`,
				status: one.status === "pending" ? "warn" : one.status,
				detail: one.detail ?? "",
				section: i,
				...(one.artifacts ? { artifacts: one.artifacts as Json } : {}),
			});
		}
		const experiment = await slotExperimentOf(a.store, section.slot).catch(() => null);
		if (experiment && experiment.status !== "draft") {
			checks.push({
				id: `sections[${i}].experiment`,
				name: `${section.slot}: its experiment`,
				status: "warn",
				detail: `The slot \`${section.slot}\` has an experiment ${experiment.status} (${experiment.read.experiment.id}, \`${experiment.read.experiment.name}\`): its variants are shown on this page over these props, as on any page that renders the slot.`,
				section: i,
			});
		}
	}
	checks.push(await nearCheck(a, content, self));
	if (content.description.trim() === "") {
		checks.push({
			id: "description",
			name: "Meta description",
			status: "warn",
			detail: "No meta description: search engines and shares make one of the page's text.",
		});
	}
	if (content.indexable && content.canonical !== null) {
		checks.push({
			id: "canonical",
			name: "Indexable, with a canonical",
			status: "warn",
			detail: `Indexable, but its canonical is \`${content.canonical}\`: search engines index that page for it, not this one.`,
		});
	}
	return { checks, landing };
}

/** How near a page is to the project's others, newest and live versions, as a check. */
async function nearCheck(
	a: PagesAsked,
	content: PageContent,
	self: string | null,
): Promise<PageCheck> {
	const others = (await storeOf(a.store)({ op: "contents" })) as PageVersion[] | null;
	const slugs = new Map<string, string>();
	const pages = [{ id: "\u0000self", text: pageProse(content) }];
	for (const one of Array.isArray(others) ? others : []) {
		if (one.page === self) continue;
		const id = `${one.page}#${one.version}`;
		slugs.set(id, one.page);
		pages.push({ id, text: pageProse(one.content) });
	}
	const found = nearDuplicates(pages).filter(
		(one) => one.a === "\u0000self" || one.b === "\u0000self",
	);
	if (found.length === 0) {
		return {
			id: "near_duplicate",
			name: "Near duplicates",
			status: "pass",
			detail: `Not near any of the project's ${slugs.size} other page versions (word shingles' Jaccard under 0.6).`,
		};
	}
	const entries = (await storeOf(a.store)({ op: "list" })) as PageEntry[];
	const slugOf = (id: string) => {
		const page = slugs.get(id);
		return entries.find((one) => one.id === page)?.slug ?? page ?? id;
	};
	const named = found
		.slice(0, 5)
		.map((one) => {
			const other = one.a === "\u0000self" ? one.b : one.a;
			return `\`${slugOf(other)}\` (${one.similarity})`;
		})
		.join(", ");
	const level = found.some((one) => one.level === "fail") ? "fail" : "warn";
	return {
		id: "near_duplicate",
		name: "Near duplicates",
		status: level,
		detail: `${level === "fail" ? "Says what another page says" : "Close to another page"}: ${named}, of 1. Google's spam policies name pages made at scale "without adding value"; give it words of its own.`,
		artifacts: { pages: found.slice(0, 20) as unknown as Json },
	};
}

// --- Reading ---------------------------------------------------------------------------

/** Page views by path these 7 days, the busiest 200: what `list_pages` counts each route by. */
export async function trafficOf(
	ask: (question: WholeQuestion) => Promise<unknown>,
	now: number,
): Promise<Map<string, number>> {
	const answer = await ask(
		readQuestion({
			kind: "trend",
			window: { from: new Date(now - 7 * 86_400_000).toISOString() },
			interval: "total",
			series: [{ event: "$pageview" }],
			breakdowns: [{ type: "event", property: "$pathname" }],
			breakdown_limit: 200,
		}) as WholeQuestion,
	);
	const rows = (answer as { results?: { series?: unknown } } | null)?.results?.series;
	const out = new Map<string, number>();
	for (const row of Array.isArray(rows) ? rows : []) {
		const one = row as { breakdown?: (string | null)[] | null; other?: boolean; total?: number };
		const path = one.other ? null : (one.breakdown?.[0] ?? null);
		if (path) out.set(path, (out.get(path) ?? 0) + (one.total ?? 0));
	}
	return out;
}

/** `GET /v0/pages`: the pages, the landing route, and each route with its slots, traffic and experiments. */
export async function listPages(a: PagesAsked): Promise<Response> {
	const entries = (await storeOf(a.store)({ op: "list" })) as PageEntry[];
	const catalogue = await deployedCatalogue(a.store);
	const landing = landingOf(catalogue);
	const traffic = a.traffic ? await a.traffic().catch(() => null) : null;
	const experiments = new Map<
		string,
		{ slot: string; id: number; name: string; status: string } | null
	>();
	const routes = [];
	for (const [route, slots] of Object.entries(catalogue?.routes ?? {}).sort()) {
		const shown = [];
		for (const slot of slots) {
			if (!experiments.has(slot)) {
				const found = await slotExperimentOf(a.store, slot).catch(() => null);
				experiments.set(
					slot,
					found
						? {
								slot,
								id: found.read.experiment.id,
								name: found.read.experiment.name,
								status: found.status,
							}
						: null,
				);
			}
			const one = experiments.get(slot);
			if (one) shown.push(one);
		}
		let pageviews: number | null = null;
		if (traffic) {
			pageviews = 0;
			for (const [path, count] of traffic) if (routeMatches(route, path)) pageviews += count;
		}
		routes.push({ route, slots, pageviews, experiments: shown });
	}
	const hosts = [...(await a.hosts().catch(() => new Set<string>()))];
	return json({
		results: entries.map((entry) => pageJson(a, entry, landing)),
		landing,
		routes,
		hosts,
	});
}

/** `GET /v0/pages/sections`: the landing route's section slots, each as a form. */
export async function pageSections(a: PagesAsked): Promise<Response> {
	const catalogue = await deployedCatalogue(a.store);
	const landing = landingOf(catalogue);
	const sections = [];
	let brand: Json | null = null;
	for (const key of landing.sections) {
		const entry = slotEntry(catalogue, key);
		if (!entry) continue;
		const pack = await slotBrand(a.store, entry.key);
		brand ??= pack ? { hash: pack.hash, enums: pack.enums } : null;
		sections.push({
			slot: entry.key,
			version: entry.version,
			schema: entry.schema,
			locked: entry.locked,
			fields: slotFields(entry.schema, { locked: entry.locked, enums: pack?.enums ?? null }),
		});
	}
	if (a.forms && landing.routes.length > 0) {
		const options = (await a.forms.listForms()).filter(embeddable).map((form) => ({
			const: form.id,
			title: form.name,
		}));
		const schema = {
			type: "object",
			properties: { form: { title: "Form", type: "string", oneOf: options } },
			required: ["form"],
		};
		sections.push({
			slot: FORM_SECTION,
			version: 1,
			schema,
			locked: [],
			fields: options.length ? slotFields(schema) : [],
		});
	}
	return json({ landing: { routes: landing.routes, prefix: landing.prefix }, sections, brand });
}

/** `GET /v0/pages/{id}`: a page, and one of its versions. */
export async function getPage(a: PagesAsked): Promise<Response> {
	const entry = await entryOf(a);
	const asked = a.url.searchParams.get("version");
	const n = asked === null ? entry.latest : Number(asked);
	if (!Number.isSafeInteger(n) || n < 1) {
		throw invalid("invalid_value", "`version` is a whole number from 1", "version");
	}
	const landing = landingOf(await deployedCatalogue(a.store));
	return json(pageJson(a, entry, landing, await versionOf(a, entry, n)));
}

/** `GET /v0/pages/{id}/versions`: its versions kept, newest first. */
export async function listVersions(a: PagesAsked): Promise<Response> {
	const entry = await entryOf(a);
	const all = (await storeOf(a.store)({ op: "versions", id: entry.id })) as PageVersion[];
	return json({ results: all.map(versionJson) });
}

// --- Writing ---------------------------------------------------------------------------

const newId = () => `pg_${crypto.randomUUID().replaceAll("-", "").slice(0, 24)}`;

/** Only a person marks a page indexable: an agent's draft keeps what the page said. */
function indexableHeld(person: boolean, before: boolean, after: boolean): void {
	if (person || !after || before) return;
	throw new ApiError(403, {
		type: "permission_denied",
		code: "person_marks_indexable",
		detail:
			"Only a person marks a landing page indexable: an agent's draft keeps it out of search (`indexable: false`), as a paid landing page is unless a person says otherwise.",
		attr: "indexable",
	});
}

/** `POST /v0/pages`: a page made, at version 1, its checks with it. */
export async function createPage(a: PagesAsked, body: unknown): Promise<Response> {
	const { by, person } = await writerOf(a);
	const parsed = v.safeParse(PageCreateRequest, body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "a landing page");
	const sent = parsed.output;
	const content: PageContent = {
		title: sent.title,
		description: sent.description ?? "",
		canonical: sent.canonical ?? null,
		indexable: sent.indexable ?? false,
		sections: await snapshotForms(a, sent.sections),
	};
	indexableHeld(person, false, content.indexable);
	const id = newId();
	const { checks, landing } = await checked(a, content, id);
	const now = a.now();
	const hash = pageHash(content);
	const version: PageVersion = {
		page: id,
		version: 1,
		hash,
		content,
		at: now,
		by,
		note: sent.note ?? null,
		checks,
		worst: worstOf(checks),
		from: null,
	};
	const entry: PageEntry = {
		id,
		slug: sent.slug,
		created_at: now,
		created_by: by,
		updated_at: now,
		updated_by: by,
		latest: 1,
		latest_hash: hash,
		live: null,
		live_hash: null,
		live_indexable: false,
		published_at: null,
		published_by: null,
		request: null,
	};
	const made = await storeOf(a.store)({ op: "create", entry, version });
	if (isRefusal(made)) throw refusedError(made);
	return json(
		{
			...pageJson(a, entry, landing, version),
			next: nextOf(version, entry),
		},
		201,
	);
}

const nextOf = (version: PageVersion, entry: PageEntry) =>
	version.worst === "fail"
		? `Saved as version ${version.version}, shown to no visitor. A check failed: fix it and save again before asking for it to go live.`
		: `Saved as version ${version.version}, shown to no visitor. See it on the site with a preview link (\`POST /v0/pages/${entry.id}/preview\`), and ask a person to publish it (\`POST /v0/pages/${entry.id}/submit\`).`;

/** `POST /v0/pages/{id}/versions`: a new version over the one read, or from an older one. */
export async function savePage(a: PagesAsked, body: unknown): Promise<Response> {
	const { by, person } = await writerOf(a);
	const parsed = v.safeParse(PageSaveRequest, body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "a landing page's version");
	const sent = parsed.output;
	const entry = await entryOf(a);
	if (sent.expected_version !== entry.latest) {
		throw new ApiError(409, {
			type: "invalid_request",
			code: "page_stale",
			detail: `Landing page \`${entry.slug}\` is at version ${entry.latest}, not ${sent.expected_version}: read it again and save over that.`,
			extra: { latest: entry.latest },
		});
	}
	const base = await versionOf(a, entry, sent.from ?? entry.latest);
	const content: PageContent = {
		title: sent.title ?? base.content.title,
		description: sent.description ?? base.content.description,
		canonical: sent.canonical === undefined ? base.content.canonical : sent.canonical,
		indexable: sent.indexable ?? base.content.indexable,
		sections: sent.sections ? await snapshotForms(a, sent.sections) : base.content.sections,
	};
	const latest = await versionOf(a, entry, entry.latest);
	indexableHeld(person, latest.content.indexable || base.content.indexable, content.indexable);
	const { checks, landing } = await checked(a, content, entry.id);
	const saved = await storeOf(a.store)({
		op: "draft",
		id: entry.id,
		expected: entry.latest,
		version: {
			page: entry.id,
			hash: pageHash(content),
			content,
			at: a.now(),
			by,
			note: sent.note ?? null,
			checks,
			worst: worstOf(checks),
			from: sent.from ?? null,
		},
	});
	if (isRefusal(saved)) throw refusedError(saved);
	const version = saved as PageVersion;
	const now = await entryOf(a);
	return json({ ...pageJson(a, now, landing, version), next: nextOf(version, now) }, 201);
}

/**
 * Whose a page is besides the caller's: whoever else made it, saved a
 * version it keeps, or published it. None where it is the caller's alone.
 */
async function othersOf(a: PagesAsked, entry: PageEntry): Promise<PagePrincipal[]> {
	const versions = (await storeOf(a.store)({ op: "versions", id: entry.id })) as PageVersion[];
	const others = new Map<string, PagePrincipal>();
	for (const one of [
		entry.created_by,
		entry.updated_by,
		entry.published_by,
		...(Array.isArray(versions) ? versions.map((version) => version.by) : []),
	]) {
		if (one && one.id !== a.caller.id) others.set(one.id, one);
	}
	return [...others.values()];
}

/**
 * `DELETE /v0/pages/{id}`: a page no visitor is shown, removed with its
 * versions. A person's to remove, whoever made it; an agent's only where
 * the page is its own alone, as an agent touches only what it made (§5.45):
 * a delete takes every version with it, a person's draft and what a person
 * saved among them, and nothing puts one back.
 */
export async function deletePage(a: PagesAsked): Promise<Response> {
	const { person } = await writerOf(a);
	const entry = await entryOf(a);
	if (!person) {
		const others = await othersOf(a, entry);
		if (others.length > 0) {
			throw new ApiError(403, {
				type: "permission_denied",
				code: "agent_not_yours",
				detail: `Landing page \`${entry.slug}\` is not this credential's alone: ${others.map((one) => one.label || one.id).join(", ")} made it, saved a version of it or published it. An agent deletes only a page it made and no one else saved to; a person deletes this one in the app.`,
				extra: { others: others.map((one) => one.id) },
			});
		}
	}
	const removed = await storeOf(a.store)({ op: "remove", id: entry.id });
	if (isRefusal(removed)) throw refusedError(removed);
	return json(pageJson(a, entry, landingOf(await deployedCatalogue(a.store))));
}

/** The refusal a page is asked of a person with: no one makes a page live unasked. */
const PUBLISH_REVIEW = "page_publish_review" as const;

/** The site's origin a preview link is made on: the one sent, else the project's main host (the first of its own, `ownHosts`). */
async function originFor(a: PagesAsked, sent: string | undefined): Promise<string | null> {
	if (sent !== undefined) return pageOf(sent).origin;
	const hosts = [...(await a.hosts().catch(() => new Set<string>()))];
	return hosts[0] ? `https://${hosts[0]}` : null;
}

/** A preview link of a version, on `origin`: null where the deployment has no preview key or the catalogue no landing route. */
async function previewLink(
	a: PagesAsked,
	entry: PageEntry,
	version: PageVersion,
	origin: string,
	expiresAt: number,
): Promise<string | null> {
	if (!a.previewKey) return null;
	const landing = landingOf(await deployedCatalogue(a.store));
	const path = pathOf(landing, entry.slug);
	if (!path) return null;
	const key = await previewKeyFor(await a.previewKey(), a.project);
	const token = await mintPagePreview(key, {
		project: a.project,
		slug: entry.slug,
		hash: version.hash,
		expiresAt,
	});
	const url = new URL(path, origin);
	url.searchParams.set(PAGE_PREVIEW_PARAMETER, token);
	return url.href;
}

/**
 * A version asked of a person to go live: the publish call, its checks and
 * a preview link with it. The 202 answer, after the page notes the request;
 * 409 where the project asks no one.
 */
async function askToPublish(
	a: PagesAsked,
	entry: PageEntry,
	version: PageVersion,
	request: Request,
): Promise<Response> {
	if (version.worst === "fail") {
		throw new ApiError(409, {
			type: "invalid_request",
			code: "page_checks_failed",
			detail: `Version ${version.version} of landing page \`${entry.slug}\` failed a check (${version.checks
				.filter((one) => one.status === "fail")
				.map((one) => `\`${one.id}\``)
				.join(", ")}): save a version that passes, and ask for that.`,
		});
	}
	if (entry.live === version.version) {
		throw new ApiError(409, {
			type: "invalid_request",
			code: "page_live_already",
			detail: `Version ${version.version} of landing page \`${entry.slug}\` is live already.`,
		});
	}
	await checkPublishedForms(a, version);
	const until = a.now() + PAGE_PREVIEW_DEFAULT_SECONDS * 24 * 1000;
	const origin = await originFor(a, undefined).catch(() => null);
	const preview = origin
		? await previewLink(a, entry, version, origin, until).catch(() => null)
		: null;
	const refused = {
		code: PUBLISH_REVIEW,
		status: 403 as const,
		detail: `Landing page \`${entry.slug}\` was made without a merge, and such a page goes live only once a person approves it, whoever asks.`,
	};
	const url = new URL(request.url);
	const asked = await escalate(
		{
			...a.escalation,
			operation: "publishPage",
			store: a.store,
			request,
			url,
			id: entry.id,
			caller: a.caller,
			...(a.via ? { via: a.via } : {}),
			now: a.now,
			anyone: true,
			evidence: {
				checks: version.checks.map((one) => ({
					id: `page.${one.id}`,
					name: one.name,
					status: one.status,
					detail: one.detail,
					source: "plovent" as const,
				})),
				previews: preview
					? [
							{
								flag: `page:${entry.slug}`,
								variant: `version ${version.version}`,
								url: preview,
								expires_at: until,
							},
						]
					: [],
			},
		},
		new PolicyRefusal(refused, a.now()),
	);
	if (asked instanceof Response) {
		const made = (await asked.clone().json()) as { request?: { id?: unknown } };
		const id = made.request?.id;
		if (typeof id === "number") {
			await storeOf(a.store)({
				op: "submit",
				id: entry.id,
				version: version.version,
				request: id,
				now: a.now(),
			});
		}
		return asked;
	}
	if (asked && "dry_run_asks" in asked) return json({ dry_run: true, approval_required: true });
	throw new ApiError(409, {
		type: "invalid_request",
		code: "approvals_off",
		detail: `Not asked: this project asks no person to approve changes (\`agent_writes.approvals\` is off, or agents' writes are), and a landing page made without a merge goes live only by a person's approval. Turn approvals on to publish it.`,
	});
}

/** `POST /v0/pages/{id}/submit`: a version asked to go live, as a change request whoever asks. */
export async function submitPage(a: PagesAsked, body: unknown): Promise<Response> {
	await writerOf(a);
	const parsed = v.safeParse(PageSubmitRequest, body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "a submission");
	const entry = await entryOf(a);
	const version = await versionOf(a, entry, parsed.output.version ?? entry.latest);
	const url = new URL(`/v0/pages/${encodeURIComponent(entry.id)}/publish`, a.url.origin);
	for (const [name, value] of a.url.searchParams) {
		if (name === "project") url.searchParams.set(name, value);
	}
	const note = parsed.output.note;
	const request = new Request(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			// The person's note, as an agent's intent is said: the request's reason.
			...(note ? { [INTENT_HEADER]: encodeURIComponent(note) } : {}),
		},
		body: JSON.stringify({ version: version.version, live: entry.live }),
	});
	return askToPublish(a, entry, version, request);
}

/**
 * `POST /v0/pages/{id}/publish`: a version made live, as a change request's
 * approval alone, over the version live when it was asked. Called directly,
 * it is asked of a person instead.
 */
export async function publishPage(a: PagesAsked, body: unknown): Promise<Response> {
	const parsed = v.safeParse(PagePublishRequest, body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "a publish");
	const entry = await entryOf(a);
	const version = await versionOf(a, entry, parsed.output.version);
	if (!a.approval) {
		return askToPublish(a, entry, version, a.request);
	}
	if (version.worst === "fail") {
		throw new ApiError(409, {
			type: "invalid_request",
			code: "page_checks_failed",
			detail: `Version ${version.version} of landing page \`${entry.slug}\` failed a check: it is never made live.`,
		});
	}
	await checkPublishedForms(a, version);
	const published = await storeOf(a.store)({
		op: "publish",
		id: entry.id,
		version: version.version,
		expected_live: parsed.output.live,
		by: { id: a.caller.id, label: a.caller.label },
		now: a.now(),
	});
	if (isRefusal(published)) throw refusedError(published);
	const landing = landingOf(await deployedCatalogue(a.store));
	return json(pageJson(a, published as PageEntry, landing, version));
}

/**
 * `POST /v0/pages/{id}/unpublish`: a page taken down at once by a person; a
 * limited credential's asked of one.
 */
export async function unpublishPage(a: PagesAsked): Promise<Response> {
	const entry = await entryOf(a);
	if (entry.live === null) {
		throw new ApiError(409, {
			type: "invalid_request",
			code: "page_not_live",
			detail: `Landing page \`${entry.slug}\` is shown to no visitor already.`,
		});
	}
	if (isLimited(a.caller) && !a.approval) {
		const asked = await escalate(
			{
				...a.escalation,
				operation: "unpublishPage",
				store: a.store,
				request: a.request,
				url: a.url,
				id: entry.id,
				caller: a.caller,
				...(a.via ? { via: a.via } : {}),
				now: a.now,
			},
			new PolicyRefusal(
				{
					code: PUBLISH_REVIEW,
					status: 403,
					detail: `A limited credential takes landing page \`${entry.slug}\` down only once a person approves it.`,
				},
				a.now(),
			),
		);
		if (asked instanceof Response) return asked;
		throw new ApiError(403, {
			type: "permission_denied",
			code: PUBLISH_REVIEW,
			detail: `A limited credential takes landing page \`${entry.slug}\` down only once a person approves it, and this project asks no one: a person takes it down.`,
		});
	}
	const down = await storeOf(a.store)({
		op: "unpublish",
		id: entry.id,
		by: { id: a.caller.id, label: a.caller.label },
		now: a.now(),
	});
	if (isRefusal(down)) throw refusedError(down);
	return json(pageJson(a, down as PageEntry, landingOf(await deployedCatalogue(a.store))));
}

/** `POST /v0/pages/{id}/preview`: a link showing a version on the site, until it lapses. */
export async function previewPage(a: PagesAsked, body: unknown): Promise<Response> {
	const parsed = v.safeParse(PagePreviewRequest, body ?? {});
	if (!parsed.success) throw problemOf(parsed.issues, "a preview link");
	if (!a.previewKey) {
		throw notConfigured(
			"preview links need the preview key (the COOKIELESS Durable Object), which this deployment has not bound",
		);
	}
	const entry = await entryOf(a);
	const version = await versionOf(a, entry, parsed.output.version ?? entry.latest);
	const origin = await originFor(a, parsed.output.origin);
	if (!origin) {
		throw new ApiError(409, {
			type: "invalid_request",
			code: "no_site_host",
			detail:
				"The project has no host of its own yet to make the link on: send the site's `origin`. One is learned once the site's Worker serves a page (`@plovent/worker` with the `Site` binding or a proxy secret), or set `site_hosts` in the project's settings (`PATCH /v0/project/settings`) to the hosts its site is served on.",
		});
	}
	const expiresAt = a.now() + (parsed.output.expires_in ?? PAGE_PREVIEW_DEFAULT_SECONDS) * 1000;
	const url = await previewLink(a, entry, version, origin, expiresAt);
	if (!url) {
		throw new ApiError(409, {
			type: "invalid_request",
			code: "no_landing_route",
			detail: "The deployed catalogue has no landing route to show the page on.",
		});
	}
	return json(
		{
			url,
			version: version.version,
			hash: version.hash,
			expires_at: new Date(Math.floor(expiresAt / 1000) * 1000).toISOString(),
		},
		201,
	);
}

// --- The site's reads ------------------------------------------------------------------

/**
 * `GET /v0/pages/local`: which version of which slug is live, for the
 * site's own server, asked as the local flags feed is. An ETag spares a poll
 * that finds nothing new.
 */
export async function localIndex(store: FlagStore, request: Request): Promise<Response> {
	const index = store.pages ? ((await store.pages({ op: "index" })) as PageIndexEntry[]) : [];
	const body = JSON.stringify({ format: 1, pages: index });
	const digest = new Uint8Array(
		await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)),
	);
	const etag = `W/"pages-${Array.from(digest.slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("")}"`;
	const headers = { etag, "cache-control": "private, must-revalidate" };
	if (request.headers.get("if-none-match") === etag) {
		return new Response(null, { status: 304, headers });
	}
	return new Response(body, {
		status: 200,
		headers: { ...headers, "content-type": "application/json" },
	});
}

/** `GET /v0/pages/local/{hash}`: a version's content, by its hash: never changed, so kept as long as asked. */
export async function localContent(store: FlagStore, hash: string): Promise<Response> {
	if (!/^[0-9a-f]{64}$/u.test(hash)) throw notFound("no such page version");
	const content = store.pages ? await store.pages({ op: "content", hash }) : null;
	if (!content || Array.isArray(content) || !("sections" in content)) {
		throw notFound("no such page version");
	}
	return new Response(JSON.stringify({ hash, content }), {
		status: 200,
		headers: {
			"content-type": "application/json",
			"cache-control": "private, max-age=31536000, immutable",
		},
	});
}
