/**
 * Search Console connections (API.md §5.72): what their routes take, as
 * the routes (`searchconsole.ts`) validate it, and answer, for the OpenAPI
 * document and the app. Valibot alone, so the app reads its types without
 * the reader behind the routes.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

/** The search types a connection reads: `@plovent/warehouse/search`'s `SEARCH_TYPES`. */
export const SEARCH_TYPE_NAMES = ["web", "image", "video", "news"] as const;

const ChosenTypes = v.pipe(v.array(v.picklist(SEARCH_TYPE_NAMES)), v.minLength(1), v.maxLength(4));

/** A service account's JSON key, as the file's text or as its object. */
export const Credentials = v.strictObject({
	service_account: v.union([v.string(), v.record(v.string(), v.unknown())]),
});

export const ConnectSearchConsole = v.strictObject({
	property: v.pipe(v.string(), v.minLength(1), v.maxLength(2000)),
	credentials: Credentials,
	/** `web` always; `image`, `video`, `news` each a read of their own from 16 months back. */
	search_types: v.optional(ChosenTypes),
	/** Whether to test before keeping it: true unless said. */
	test: v.optional(v.boolean()),
});

export const ChangeSearchConsole = v.strictObject({
	search_types: v.optional(ChosenTypes),
	paused: v.optional(v.boolean()),
	credentials: v.optional(Credentials),
});

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Problem = describe(
	v.object({ code: v.string(), message: v.string(), fix: v.string() }),
	"Why the property cannot be read, and exactly what to do where",
);

const SearchTypes = v.array(v.picklist(SEARCH_TYPE_NAMES));

const SearchConsoleConnection = describe(
	v.object({
		id: v.string(),
		property: describe(
			v.string(),
			"As Search Console lists it: `https://example.com/` or `sc-domain:example.com`",
		),
		search_types: SearchTypes,
		credential: describe(
			v.object({
				kind: v.literal("service_account"),
				hint: v.string(),
				cloud_project: v.nullable(v.string()),
			}),
			"The service account's email and Cloud project; never the key",
		),
		permission: describe(
			v.nullable(v.string()),
			"The service account's permission on the property, as Search Console listed it",
		),
		status: v.picklist(["active", "paused", "needs_setup"]),
		setup: v.nullable(Problem),
		created_at: v.number(),
		created_by: v.nullable(v.string()),
		updated_at: v.number(),
		next_read_at: v.nullable(v.number()),
		read_through: describe(
			v.record(v.string(), v.string()),
			"By search type, the last Pacific day every table holds; `generative_ai`, the last day AI Overviews and AI Mode's tables (`search_ai_*`) hold",
		),
		sitemaps_day: v.nullable(v.string()),
		last_success_at: v.nullable(v.number()),
	}),
	"A Search Console property connected: never its key",
);

const SearchConsoleTest = describe(
	v.object({
		ok: v.boolean(),
		permission: v.optional(v.nullable(v.string())),
		notes: v.optional(v.array(v.string())),
		kind: v.optional(v.picklist(["setup", "rate_limited", "invalid"])),
		problem: v.optional(Problem),
	}),
	"`GET /sites`: the service account's permission on the property, or what to do first",
);

const SearchConsoleRun = describe(
	v.object({
		id: v.string(),
		connection: v.string(),
		trigger: v.picklist(["daily", "manual"]),
		day: v.string(),
		windows: v.array(
			v.object({
				search_type: v.string(),
				scope: v.optional(
					describe(
						v.literal("generative_ai"),
						"AI Overviews and AI Mode's figures, into the `search_ai_*` tables",
					),
				),
				from: v.string(),
				to: v.string(),
			}),
		),
		sitemaps: v.boolean(),
		status: v.picklist(["running", "completed", "failed", "deferred"]),
		started_at: v.number(),
		finished_at: v.nullable(v.number()),
		created_by: v.nullable(v.string()),
		rows: v.record(v.string(), v.number()),
		requests: v.number(),
		error: v.nullable(Problem),
	}),
	"One read of the property: the Pacific days of each search type it reads, and of AI Overviews and AI Mode",
);

const SearchConsoleConnections = describe(
	v.object({
		results: v.array(SearchConsoleConnection),
		tables: v.array(v.object({ name: v.string(), description: v.string() })),
	}),
	"The project's Search Console properties, and the tables SQL reads them in",
);

const SearchConsoleConnected = describe(
	v.object({
		connection: v.nullable(SearchConsoleConnection),
		test: v.nullable(SearchConsoleTest),
	}),
	"The connection kept, and its test",
);

const SearchConsoleDetail = describe(
	v.object({ connection: SearchConsoleConnection, runs: v.array(SearchConsoleRun) }),
	"The connection, and its last ten runs",
);

export const COMPONENTS = {
	SearchConsoleConnection,
	SearchConsoleConnections,
	SearchConsoleConnected,
	SearchConsoleDetail,
	SearchConsoleRun,
	SearchConsoleRunStarted: describe(v.object({ run: SearchConsoleRun }), "The read started"),
	SearchConsoleTest,
	ConnectSearchConsole: describe(
		ConnectSearchConsole,
		"The property (pasted as it is: brought to Search Console's form), the service account's JSON key, and the search types beside `web`",
	),
	ChangeSearchConsole: describe(
		ChangeSearchConsole,
		"Search types, paused or not, a new key (tested)",
	),
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
}

type SearchOperation = Extract<
	OperationId,
	| "listSearchConsole"
	| "connectSearchConsole"
	| "searchConsoleConnection"
	| "updateSearchConsole"
	| "removeSearchConsole"
	| "testSearchConsole"
	| "syncSearchConsole"
>;

export function searchDocs(h: DocHelpers): Record<SearchOperation, Doc> {
	const { answer, body, failures } = h;
	return {
		listSearchConsole: {
			summary:
				"The project's Search Console properties (§5.72), and the `search_analytics_*`, `search_ai_*` and `search_sitemaps` tables SQL reads them in",
			responses: {
				"200": answer("The connections", "SearchConsoleConnections"),
				...failures(401, 403, 404),
			},
		},
		connectSearchConsole: {
			summary:
				"Connect a Search Console property with the customer's own service account (§5.72): tested with `GET /sites`, sealed, never said back, read daily from 16 months back; a person's, never the agent template's",
			requestBody: { required: true, ...body("ConnectSearchConsole") },
			responses: {
				"201": answer(
					"The connection kept, read at once where its test passed",
					"SearchConsoleConnected",
				),
				...failures(400, 401, 403, 404, 409),
			},
		},
		searchConsoleConnection: {
			summary: "A Search Console connection and its last runs (§5.72)",
			responses: {
				"200": answer("The connection", "SearchConsoleDetail"),
				...failures(401, 403, 404),
			},
		},
		updateSearchConsole: {
			summary:
				"Change a Search Console connection's search types, pause or resume it, or give it a new key, which is tested (§5.72)",
			requestBody: { required: true, ...body("ChangeSearchConsole") },
			responses: {
				"200": answer("The connection", "SearchConsoleConnected"),
				...failures(400, 401, 403, 404),
			},
		},
		removeSearchConsole: {
			summary:
				"Disconnect a Search Console property (§5.72): read no more, a read running stopped at its next step; its tables' rows kept",
			responses: {
				"200": answer("The connection as it was", "SearchConsoleConnected"),
				...failures(401, 403, 404),
			},
		},
		testSearchConsole: {
			summary:
				"Test a Search Console connection (§5.72): `GET /sites`, its setup problem said as what to do (add the service account as a Restricted user, enable the API, a new key)",
			responses: {
				"200": answer("The test", "SearchConsoleConnected"),
				...failures(401, 403, 404, 409),
			},
		},
		syncSearchConsole: {
			summary:
				"Read a Search Console property now (§5.72), where no read runs and the day's four by hand allow it",
			responses: {
				"202": answer("The read started", "SearchConsoleRunStarted"),
				...failures(401, 403, 404, 409),
			},
		},
	};
}
