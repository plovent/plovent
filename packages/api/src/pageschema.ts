/**
 * Landing pages made without a merge (API.md §5.68, the internal plan
 * plan's F1): what their routes take and answer, for the routes themselves
 * (the requests) and the OpenAPI document (both).
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Json = v.record(v.string(), v.unknown());

const SLUG = v.pipe(
	v.string(),
	v.regex(/^[a-z0-9](?:[a-z0-9-]{0,78}[a-z0-9])?$/u),
	v.description(
		"One path segment: lowercase letters, digits and inner hyphens, at most 80. The page is the landing route's, `/lp/<slug>` in the templates",
	),
);
const TITLE = v.pipe(v.string(), v.minLength(1), v.maxLength(120));
const DESCRIPTION = v.pipe(v.string(), v.maxLength(320));
const CANONICAL = v.nullable(v.pipe(v.string(), v.maxLength(2000)));
const NOTE = v.pipe(v.string(), v.maxLength(2000));
const VERSION = v.pipe(v.number(), v.integer(), v.minValue(1));

export const PageSectionInput = v.strictObject({
	slot: describe(
		v.pipe(v.string(), v.minLength(1), v.maxLength(100)),
		"A section slot's key: one the deployed catalogue says the landing route renders",
	),
	props: describe(
		Json,
		"Its props, whole: its slot's schema checks them, its locked props never set",
	),
});

const sectionsField = describe(
	v.pipe(v.array(PageSectionInput), v.minLength(1), v.maxLength(40)),
	"The page's sections, in order: 1 to 40",
);

export const PageCreateRequest = v.strictObject({
	slug: SLUG,
	title: describe(TITLE, "The page's `<title>`"),
	description: v.optional(describe(DESCRIPTION, "Its meta description")),
	canonical: v.optional(
		describe(
			CANONICAL,
			"Its canonical: an absolute `https:` URL, or a path on the site; null for its own URL",
		),
	),
	indexable: v.optional(
		describe(
			v.boolean(),
			"Whether search engines may index it: false unless sent, and only a person sends true",
		),
	),
	sections: sectionsField,
	note: v.optional(describe(NOTE, "What the writer says of it: shown to whoever approves it")),
});

export const PageSaveRequest = v.strictObject({
	expected_version: describe(
		VERSION,
		"The version read and edited: a save over another is refused, 409 `page_stale`",
	),
	from: v.optional(
		describe(
			VERSION,
			"A kept version to start from: its content, with what else is sent laid over it. Putting an older version back is saving from it and asking to publish that",
		),
	),
	title: v.optional(TITLE),
	description: v.optional(DESCRIPTION),
	canonical: v.optional(CANONICAL),
	indexable: v.optional(v.boolean()),
	sections: v.optional(sectionsField),
	note: v.optional(NOTE),
});

export const PageSubmitRequest = v.strictObject({
	version: v.optional(describe(VERSION, "The version asked to go live: the newest unless sent")),
	note: v.optional(describe(NOTE, "Why: the request's reason")),
});

export const PagePublishRequest = v.strictObject({
	version: describe(VERSION, "The version to make live"),
	live: describe(
		v.nullable(VERSION),
		"The version live when this was asked, null for none: refused where it has changed since",
	),
});

export const PagePreviewRequest = v.strictObject({
	version: v.optional(describe(VERSION, "The version shown: the newest unless sent")),
	origin: v.optional(
		describe(
			v.pipe(v.string(), v.maxLength(500)),
			"The site's origin, `https://…`: the project's main host (the first of its `site_hosts`, §5.16) unless sent",
		),
	),
	expires_in: v.optional(
		describe(
			v.pipe(v.number(), v.integer(), v.minValue(60), v.maxValue(7 * 24 * 3600)),
			"Seconds the link lasts: 3,600 unless sent, at most seven days",
		),
	),
});

const Principal = v.object({ id: v.string(), label: v.string() });

const Check = v.object({
	id: v.string(),
	name: v.string(),
	status: v.picklist(["pass", "warn", "fail"]),
	detail: v.string(),
	section: v.optional(v.number()),
	artifacts: v.optional(Json),
});

export const PageContentDoc = v.object({
	title: v.string(),
	description: v.string(),
	canonical: v.nullable(v.string()),
	indexable: v.boolean(),
	sections: v.array(v.object({ slot: v.string(), props: Json })),
});

export const PageVersionDoc = v.object({
	version: v.number(),
	hash: describe(
		v.string(),
		"SHA-256 of its content's canonical JSON: what the site fetches it by",
	),
	content: PageContentDoc,
	at: v.string(),
	by: Principal,
	note: v.nullable(v.string()),
	checks: v.array(Check),
	worst: v.picklist(["pass", "warn", "fail"]),
	from: v.nullable(v.number()),
});

export const PageDoc = v.object({
	id: v.string(),
	slug: v.string(),
	path: describe(
		v.nullable(v.string()),
		"Where the site serves it: the landing route's prefix and the slug; null where the deployed catalogue has no landing route",
	),
	status: describe(
		v.picklist(["draft", "submitted", "live", "changed", "unpublished"]),
		"`draft` never live; `submitted` asked to go live; `live` at its newest version; `changed` live, with a newer version not; `unpublished` taken down",
	),
	latest: v.number(),
	live: v.nullable(v.number()),
	live_indexable: v.boolean(),
	created_at: v.string(),
	created_by: Principal,
	updated_at: v.string(),
	updated_by: Principal,
	published_at: v.nullable(v.string()),
	published_by: v.nullable(Principal),
	request: v.nullable(
		v.object({ id: v.number(), version: v.number(), approve_url: v.nullable(v.string()) }),
	),
	version: v.optional(PageVersionDoc),
	next: v.optional(v.string()),
});

export const PageList = v.object({
	results: v.array(PageDoc),
	landing: v.object({
		routes: v.array(v.string()),
		prefix: v.nullable(v.string()),
		sections: v.array(v.string()),
	}),
	routes: describe(
		v.array(
			v.object({
				route: v.string(),
				slots: v.array(v.string()),
				pageviews: v.nullable(v.number()),
				experiments: v.array(
					v.object({ slot: v.string(), id: v.number(), name: v.string(), status: v.string() }),
				),
			}),
		),
		"Each route of the deployed catalogue: the slots it renders, its page views these 7 days, and the slot experiments on them",
	),
	hosts: v.array(v.string()),
});

export const PageVersionList = v.object({ results: v.array(PageVersionDoc) });

export const PageSections = v.object({
	landing: v.object({
		routes: v.array(v.string()),
		prefix: v.nullable(v.string()),
	}),
	sections: v.array(
		v.object({
			slot: v.string(),
			version: v.number(),
			schema: Json,
			locked: v.array(v.string()),
			fields: v.array(Json),
		}),
	),
	brand: v.nullable(Json),
});

export const PagePreview = v.object({
	url: describe(
		v.string(),
		"The page with the preview's token: anyone who opens it sees that version",
	),
	version: v.number(),
	hash: v.string(),
	expires_at: v.string(),
});

export const COMPONENTS = {
	PageCreateRequest,
	PageSaveRequest,
	PageSubmitRequest,
	PagePublishRequest,
	PagePreviewRequest,
	PageDoc,
	PageList,
	PageVersionDoc,
	PageVersionList,
	PageSections,
	PagePreview,
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	query: (name: string, description: string, schema?: Doc) => Doc;
	id: Doc;
}

type PageOperation = Extract<
	OperationId,
	| "listPages"
	| "createPage"
	| "pageSections"
	| "getPage"
	| "deletePage"
	| "savePage"
	| "listPageVersions"
	| "submitPage"
	| "publishPage"
	| "unpublishPage"
	| "previewPage"
>;

/** What each operation does, takes and answers. */
export function pageDocs(h: DocHelpers): Record<PageOperation, Doc> {
	const { answer, body, failures, query, id } = h;
	return {
		listPages: {
			summary:
				"The project's landing pages made without a merge (§5.68), each with where it stands; the deployed catalogue's landing route and its section slots; and each route the catalogue maps, with its slots, page views these 7 days and slot experiments: MCP `list_pages`",
			responses: { "200": answer("The pages", "PageList"), ...failures(401, 403) },
		},
		createPage: {
			summary:
				"A landing page made (§5.68): its sections each a section slot of the deployed landing route with props its schema takes, checked before anything is written, then linted, and measured against the project's other pages for near duplicates. Shown to no visitor until a person approves it. A person's with `slot_draft:write`; an agent's with `experiment:write`, where the project lets agents write",
			requestBody: { required: true, ...body("PageCreateRequest") },
			responses: {
				"201": answer("The page, at version 1, its checks", "PageDoc"),
				...failures(400, 401, 403, 409),
			},
		},
		pageSections: {
			summary:
				"The section slots a landing page may hold (§5.68): those the deployed catalogue says the landing route renders, each with its schema, locked props and a form field a prop, as the props editor draws them",
			responses: { "200": answer("The sections", "PageSections"), ...failures(401, 403) },
		},
		getPage: {
			summary: "A landing page (§5.68), and one of its versions: the newest unless asked",
			parameters: [id, query("version", "The version to read: the newest unless sent")],
			responses: { "200": answer("The page", "PageDoc"), ...failures(401, 403, 404) },
		},
		deletePage: {
			summary:
				"A landing page removed, with every version of it (§5.68): only one no visitor is shown",
			parameters: [id],
			responses: { "200": answer("The page removed", "PageDoc"), ...failures(401, 403, 404, 409) },
		},
		savePage: {
			summary:
				"A landing page's new version (§5.68), over the version read: what is sent laid over it, or over an older one (`from`), checked as a new page is. Never shown to a visitor until a person approves it",
			parameters: [id],
			requestBody: { required: true, ...body("PageSaveRequest") },
			responses: {
				"201": answer("The page, at its new version, its checks", "PageDoc"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		listPageVersions: {
			summary: "A landing page's versions kept, newest first (§5.68)",
			parameters: [id],
			responses: { "200": answer("The versions", "PageVersionList"), ...failures(401, 403, 404) },
		},
		submitPage: {
			summary:
				"A version asked to go live (§5.68): always a change request, whoever asks, carrying its checks and a preview link; a person who may decide it publishes it by approving. An older version is put back the same way. 409 where a check failed, or the project asks no one",
			parameters: [id],
			requestBody: { required: false, ...body("PageSubmitRequest") },
			responses: {
				"202": { description: "The change request made" },
				...failures(400, 401, 403, 404, 409),
			},
		},
		publishPage: {
			summary:
				"A version made live (§5.68): only as a change request's approval. Called directly, by anyone, it is asked of a person instead (202), as `submit` asks it",
			parameters: [id],
			requestBody: { required: true, ...body("PagePublishRequest") },
			responses: {
				"200": answer("The page, live", "PageDoc"),
				"202": { description: "The change request made" },
				...failures(400, 401, 403, 404, 409),
			},
		},
		unpublishPage: {
			summary:
				"A landing page taken down (§5.68): its visitors are shown the site's own 404 from the next index the site reads, within 30 seconds. A person's at once; a limited credential's asked of a person",
			parameters: [id],
			responses: {
				"200": answer("The page, taken down", "PageDoc"),
				"202": { description: "The change request made" },
				...failures(401, 403, 404, 409),
			},
		},
		previewPage: {
			summary:
				"A preview link of a version (§5.68): the site's own landing route showing it to whoever opens the link, out of search and kept by no cache, until it lapses",
			parameters: [id],
			requestBody: { required: false, ...body("PagePreviewRequest") },
			responses: {
				"201": answer("The link", "PagePreview"),
				...failures(400, 401, 403, 404, 409, 501),
			},
		},
	};
}
