/**
 * Bing Webmaster Tools connections (API.md §5.72): what their routes take,
 * as the routes (`bingwebmaster.ts`) validate it, and answer, for the
 * OpenAPI document and the app. Valibot alone, so the app reads its types
 * without the reader behind the routes.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

/** A site as given: as Bing Webmaster Tools lists it, or a bare host. */
const Site = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(2000));
const Sites = v.pipe(v.array(Site), v.maxLength(50));

/** The key, as Bing Webmaster Tools shows it under Settings → API access. */
export const BingKey = v.strictObject({
	api_key: v.pipe(v.string(), v.trim(), v.minLength(8), v.maxLength(200)),
});

export const ConnectBingWebmaster = v.strictObject({
	credentials: BingKey,
	/** The sites to read; none: every site the key's user has verified. */
	sites: v.optional(Sites),
	/** Whether to test before keeping it: true unless said. */
	test: v.optional(v.boolean()),
});

export const ChangeBingWebmaster = v.strictObject({
	sites: v.optional(Sites),
	paused: v.optional(v.boolean()),
	credentials: v.optional(BingKey),
});

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Problem = describe(
	v.object({ code: v.string(), message: v.string(), fix: v.string() }),
	"Why the key cannot be read, and exactly what to do where",
);

const BingWebmasterConnection = describe(
	v.object({
		id: v.string(),
		sites: describe(
			v.array(v.string()),
			"The sites asked for, as given; none: every site the key's user has verified",
		),
		credential: describe(
			v.object({ kind: v.literal("api_key"), hint: v.string() }),
			"The key's last four characters; never the key",
		),
		status: v.picklist(["active", "paused", "needs_setup"]),
		setup: v.nullable(Problem),
		created_at: v.number(),
		created_by: v.nullable(v.string()),
		updated_at: v.number(),
		next_read_at: v.nullable(v.number()),
		read_sites: describe(
			v.array(v.string()),
			"The verified sites read, as Bing lists them, at the last test or read",
		),
		read_through: describe(
			v.record(v.string(), v.string()),
			"By site, the latest day `bing_query_stats` holds",
		),
		last_success_at: v.nullable(v.number()),
	}),
	"A Bing Webmaster Tools key connected: never the key",
);

const BingWebmasterTest = describe(
	v.object({
		ok: v.boolean(),
		sites: v.optional(v.array(v.string())),
		kind: v.optional(v.picklist(["setup", "rate_limited", "invalid"])),
		problem: v.optional(Problem),
	}),
	"`GetUserSites`: the verified sites read, or what to do first",
);

const BingWebmasterRun = describe(
	v.object({
		id: v.string(),
		connection: v.string(),
		trigger: v.picklist(["weekly", "manual"]),
		day: v.string(),
		sites: v.array(v.string()),
		status: v.picklist(["running", "completed", "failed", "deferred"]),
		started_at: v.number(),
		finished_at: v.nullable(v.number()),
		created_by: v.nullable(v.string()),
		rows: v.record(v.string(), v.number()),
		requests: v.number(),
		error: v.nullable(Problem),
	}),
	"One read of the key's sites: each site's query, page and crawl figures and crawl issues",
);

const BingWebmasterConnections = describe(
	v.object({
		results: v.array(BingWebmasterConnection),
		tables: v.array(v.object({ name: v.string(), description: v.string() })),
	}),
	"The project's Bing Webmaster Tools keys, and the tables SQL reads them in",
);

const BingWebmasterConnected = describe(
	v.object({
		connection: v.nullable(BingWebmasterConnection),
		test: v.nullable(BingWebmasterTest),
	}),
	"The connection kept, and its test",
);

const BingWebmasterDetail = describe(
	v.object({ connection: BingWebmasterConnection, runs: v.array(BingWebmasterRun) }),
	"The connection, and its last ten runs",
);

export const COMPONENTS = {
	BingWebmasterConnection,
	BingWebmasterConnections,
	BingWebmasterConnected,
	BingWebmasterDetail,
	BingWebmasterRun,
	BingWebmasterRunStarted: describe(v.object({ run: BingWebmasterRun }), "The read started"),
	BingWebmasterTest,
	ConnectBingWebmaster: describe(
		ConnectBingWebmaster,
		"The key (Bing Webmaster Tools, Settings → API access), and the sites to read: none for every verified site",
	),
	ChangeBingWebmaster: describe(ChangeBingWebmaster, "Sites, paused or not, a new key (tested)"),
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
}

type BingOperation = Extract<
	OperationId,
	| "listBingWebmaster"
	| "connectBingWebmaster"
	| "bingWebmasterConnection"
	| "updateBingWebmaster"
	| "removeBingWebmaster"
	| "testBingWebmaster"
	| "syncBingWebmaster"
>;

export function bingDocs(h: DocHelpers): Record<BingOperation, Doc> {
	const { answer, body, failures } = h;
	return {
		listBingWebmaster: {
			summary:
				"The project's Bing Webmaster Tools keys (§5.72), and the `bing_query_stats`, `bing_page_stats`, `bing_crawl_stats` and `bing_crawl_issues` tables SQL reads them in",
			responses: {
				"200": answer("The connections", "BingWebmasterConnections"),
				...failures(401, 403, 404),
			},
		},
		connectBingWebmaster: {
			summary:
				"Connect a Bing Webmaster Tools API key (§5.72): tested with `GetUserSites`, sealed, never said back, read weekly; a person's, never the agent template's",
			requestBody: { required: true, ...body("ConnectBingWebmaster") },
			responses: {
				"201": answer(
					"The connection kept, read at once where its test passed",
					"BingWebmasterConnected",
				),
				...failures(400, 401, 403, 404, 409),
			},
		},
		bingWebmasterConnection: {
			summary: "A Bing Webmaster Tools connection and its last runs (§5.72)",
			responses: {
				"200": answer("The connection", "BingWebmasterDetail"),
				...failures(401, 403, 404),
			},
		},
		updateBingWebmaster: {
			summary:
				"Change a Bing Webmaster Tools connection's sites, pause or resume it, or give it a new key, which is tested (§5.72)",
			requestBody: { required: true, ...body("ChangeBingWebmaster") },
			responses: {
				"200": answer("The connection", "BingWebmasterConnected"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		removeBingWebmaster: {
			summary:
				"Disconnect a Bing Webmaster Tools key (§5.72): read no more, a read running stopped at its next step; its tables' rows kept",
			responses: {
				"200": answer("The connection as it was", "BingWebmasterConnected"),
				...failures(401, 403, 404),
			},
		},
		testBingWebmaster: {
			summary:
				"Test a Bing Webmaster Tools connection (§5.72): `GetUserSites`, its setup problem said as what to do (a new key, a site to verify)",
			responses: {
				"200": answer("The test", "BingWebmasterConnected"),
				...failures(401, 403, 404, 409),
			},
		},
		syncBingWebmaster: {
			summary:
				"Read a Bing Webmaster Tools connection now (§5.72), where no read runs and the day's four by hand allow it",
			responses: {
				"202": answer("The read started", "BingWebmasterRunStarted"),
				...failures(401, 403, 404, 409),
			},
		},
	};
}
