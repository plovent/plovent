/**
 * An Iceberg REST catalog client: the calls a commit needs, and those that
 * make, change and drop a table of the Worker's own.
 *
 * `loadTable` answers with the table's metadata and, for R2 Data Catalog, a
 * `config` holding short-lived S3 credentials vended for the table. Those are
 * dropped here, never returned or logged: nothing in this package reads files
 * through them, and a credential that is never held cannot leak.
 *
 * Commits are optimistic. Each asserts the branch is still at the snapshot it
 * was built on; if anything committed since, the catalog answers 409 and the
 * caller rebuilds on the new snapshot. A 5xx or a lost connection is
 * different — the commit may or may not have happened — so it is reported as
 * unknown, and the caller finds out by reloading.
 */

import { parseJson, stringifyJson } from "./json.ts";
import type { Snapshot, TableMetadata, TableSchema } from "./metadata.ts";

export interface RestCatalogOptions {
	/** For R2 Data Catalog, `https://catalog.cloudflarestorage.com/<account>/<bucket>`. */
	endpoint: string;
	/** For R2 Data Catalog, `<account>_<bucket>`. */
	warehouse: string;
	token: string;
	fetch?: typeof fetch;
	/** How a refused commit waits before it is sent again; `setTimeout` unless given. */
	wait?: (ms: number) => Promise<void>;
}

/**
 * How long a commit the catalog refused as too many waits before each time
 * it is sent again: R2 Data Catalog takes only so many commits a table at
 * once and answers the rest 429 (seen on plovent-test, 2026-11-03, four
 * recordings deleted at once), having done nothing with them.
 */
export const COMMIT_BACKOFF_MS: readonly number[] = [500, 1_000, 2_000, 4_000];

export interface LoadedTable {
	metadata: TableMetadata;
	"metadata-location"?: string;
}

export type Requirement =
	| { type: "assert-table-uuid"; uuid: string }
	| { type: "assert-ref-snapshot-id"; ref: string; "snapshot-id": bigint | null }
	| { type: "assert-current-schema-id"; "current-schema-id": number }
	| { type: "assert-last-assigned-field-id"; "last-assigned-field-id": number };

export type Update =
	| { action: "add-snapshot"; snapshot: Snapshot }
	| { action: "set-snapshot-ref"; "ref-name": string; type: "branch"; "snapshot-id": bigint }
	| { action: "add-schema"; schema: TableSchema; "last-column-id": number }
	/** `-1`: the schema this commit added. */
	| { action: "set-current-schema"; "schema-id": number };

/** A table to make: its columns, unpartitioned, format version 2. */
export interface NewTable {
	schema: Omit<TableSchema, "schema-id">;
	/** Table properties, e.g. `write.parquet.compression-codec`. */
	properties?: Record<string, string>;
}

export type CommitOutcome =
	| { kind: "committed"; metadata: TableMetadata }
	/** A requirement failed: something else committed first. Rebuild and retry. */
	| { kind: "conflict"; message: string }
	/** The catalog did not say. Reload and look before trying again. */
	| { kind: "unknown"; message: string };

export class CatalogError extends Error {
	readonly status: number;
	constructor(message: string, status: number) {
		super(message);
		this.name = "CatalogError";
		this.status = status;
	}
}

/** The catalog's own words for a refusal: `{"error": {"message", "type", "code"}}`. */
function reasonOf(text: string): string {
	try {
		const body = JSON.parse(text) as { error?: { message?: unknown; type?: unknown } };
		const { message, type } = body.error ?? {};
		if (typeof message === "string")
			return typeof type === "string" ? `${type}: ${message}` : message;
	} catch {
		// Not the error model; the text itself is the best there is.
	}
	return text.slice(0, 300);
}

export class RestCatalog {
	private readonly options: RestCatalogOptions;
	private prefix: Promise<string> | null = null;

	constructor(options: RestCatalogOptions) {
		this.options = options;
	}

	/**
	 * `fetch`, called as a plain function. workerd refuses the global `fetch`
	 * called as a method of anything else — "Illegal invocation" — which is
	 * what `this.send(...)` on a stored reference would do. Measured: the first
	 * live erasure hid nothing for exactly that reason.
	 */
	private send(input: string, init?: RequestInit): Promise<Response> {
		const send = this.options.fetch ?? fetch;
		return send(input, init);
	}

	private headers(): Record<string, string> {
		return { authorization: `Bearer ${this.options.token}`, "content-type": "application/json" };
	}

	/** `/v1/config`, once: the catalog says where its tables live. */
	private async base(): Promise<string> {
		this.prefix ??= (async () => {
			const url = `${this.options.endpoint}/v1/config?warehouse=${encodeURIComponent(this.options.warehouse)}`;
			const response = await this.send(url, { headers: this.headers() });
			const text = await response.text();
			if (!response.ok)
				throw new CatalogError(
					`catalog config: ${response.status} ${reasonOf(text)}`,
					response.status,
				);
			const config = JSON.parse(text) as {
				overrides?: { prefix?: string };
				defaults?: { prefix?: string };
			};
			return config.overrides?.prefix ?? config.defaults?.prefix ?? "";
		})();
		try {
			const prefix = await this.prefix;
			return `${this.options.endpoint}/v1${prefix ? `/${prefix}` : ""}`;
		} catch (error) {
			this.prefix = null;
			throw error;
		}
	}

	private async tableUrl(namespace: string, table: string): Promise<string> {
		return `${await this.base()}/namespaces/${encodeURIComponent(namespace)}/tables/${encodeURIComponent(table)}`;
	}

	/** Makes a namespace; one already there is no error. */
	async createNamespace(namespace: string): Promise<void> {
		const response = await this.send(`${await this.base()}/namespaces`, {
			method: "POST",
			headers: this.headers(),
			body: stringifyJson({ namespace: [namespace], properties: {} }),
		});
		const text = await response.text();
		if (!response.ok && response.status !== 409) {
			throw new CatalogError(
				`create namespace ${namespace}: ${response.status} ${reasonOf(text)}`,
				response.status,
			);
		}
	}

	/** The table, or null where there is none. */
	async findTable(namespace: string, table: string): Promise<LoadedTable | null> {
		try {
			return await this.loadTable(namespace, table);
		} catch (error) {
			if (error instanceof CatalogError && error.status === 404) return null;
			throw error;
		}
	}

	/**
	 * Makes a table, unpartitioned, its files where the catalog puts them; 409
	 * where one of that name exists, which the caller decides about.
	 */
	async createTable(namespace: string, table: string, made: NewTable): Promise<LoadedTable> {
		const response = await this.send(
			`${await this.base()}/namespaces/${encodeURIComponent(namespace)}/tables`,
			{
				method: "POST",
				headers: this.headers(),
				body: stringifyJson({
					name: table,
					schema: { ...made.schema, "schema-id": 0 },
					"partition-spec": { "spec-id": 0, fields: [] },
					"write-order": { "order-id": 0, fields: [] },
					"stage-create": false,
					properties: { "format-version": "2", ...made.properties },
				}),
			},
		);
		const text = await response.text();
		if (!response.ok) {
			throw new CatalogError(
				`create ${namespace}.${table}: ${response.status} ${reasonOf(text)}`,
				response.status,
			);
		}
		const { metadata, "metadata-location": location } = parseJson(text) as LoadedTable;
		return { metadata, ...(location ? { "metadata-location": location } : {}) };
	}

	/** Drops a table and, asked to, its files; false where there was none. */
	async dropTable(namespace: string, table: string, purge = true): Promise<boolean> {
		const response = await this.send(
			`${await this.tableUrl(namespace, table)}${purge ? "?purgeRequested=true" : ""}`,
			{ method: "DELETE", headers: this.headers() },
		);
		const text = await response.text();
		if (response.status === 404) return false;
		if (!response.ok) {
			throw new CatalogError(
				`drop ${namespace}.${table}: ${response.status} ${reasonOf(text)}`,
				response.status,
			);
		}
		return true;
	}

	async loadTable(namespace: string, table: string): Promise<LoadedTable> {
		const response = await this.send(await this.tableUrl(namespace, table), {
			headers: this.headers(),
		});
		const text = await response.text();
		if (!response.ok) {
			throw new CatalogError(
				`load ${namespace}.${table}: ${response.status} ${reasonOf(text)}`,
				response.status,
			);
		}
		const { metadata, "metadata-location": location } = parseJson(text) as LoadedTable;
		return { metadata, ...(location ? { "metadata-location": location } : {}) };
	}

	async commitTable(
		namespace: string,
		table: string,
		requirements: Requirement[],
		updates: Update[],
	): Promise<CommitOutcome> {
		const url = await this.tableUrl(namespace, table);
		const body = stringifyJson({
			identifier: { namespace: [namespace], name: table },
			requirements,
			updates,
		});
		const wait = this.options.wait ?? ((ms) => new Promise<void>((done) => setTimeout(done, ms)));
		let response: Response;
		let text: string;
		for (let attempt = 0; ; attempt++) {
			try {
				response = await this.send(url, { method: "POST", headers: this.headers(), body });
			} catch (error) {
				return { kind: "unknown", message: error instanceof Error ? error.message : String(error) };
			}
			text = await response.text();
			// Refused before anything was done: the same commit, sent again, asks the same.
			const backoff = COMMIT_BACKOFF_MS[attempt];
			if (response.status !== 429 || backoff === undefined) break;
			await wait(backoff);
		}
		if (response.ok)
			return { kind: "committed", metadata: (parseJson(text) as LoadedTable).metadata };
		if (response.status === 409) return { kind: "conflict", message: reasonOf(text) };
		if (response.status >= 500)
			return { kind: "unknown", message: `${response.status} ${reasonOf(text)}` };
		throw new CatalogError(
			`commit ${namespace}.${table}: ${response.status} ${reasonOf(text)}`,
			response.status,
		);
	}
}
