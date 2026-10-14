/**
 * An in-memory REST catalog and object store, for tests: requirements
 * checked, updates applied, and — on cue — another writer committing first,
 * or an answer lost after the commit went through. Not for production use.
 */

import type { ObjectStore } from "./deletes.ts";
import { parseJson, stringifyJson } from "./json.ts";
import type { Snapshot, TableMetadata, TableSchema } from "./metadata.ts";

export class MemoryStore implements ObjectStore {
	readonly objects = new Map<string, Uint8Array>();
	async get(location: string): Promise<Uint8Array | null> {
		return this.objects.get(location) ?? null;
	}
	async put(location: string, bytes: Uint8Array): Promise<void> {
		this.objects.set(location, bytes);
	}
	async delete(location: string): Promise<void> {
		this.objects.delete(location);
	}
	under(prefix: string): string[] {
		return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
	}
}

/** A format-version 2 table never written to, laid out by `days(__ingest_ts)` as Pipelines makes them. */
export function emptyTable(
	location: string,
	fields: Array<{ id: number; name: string; type: string }>,
): TableMetadata {
	return {
		"format-version": 2,
		"table-uuid": crypto.randomUUID(),
		location,
		"last-sequence-number": 0,
		"current-snapshot-id": null,
		snapshots: [],
		"current-schema-id": 0,
		schemas: [
			{
				"schema-id": 0,
				type: "struct",
				fields: [{ id: 1, name: "__ingest_ts", type: "timestamp" }, ...fields].map((f) => ({
					...f,
					required: true,
				})),
			},
		],
		"default-spec-id": 0,
		"partition-specs": [
			{
				"spec-id": 0,
				fields: [{ name: "__ingest_ts_day", transform: "day", "source-id": 1, "field-id": 1000 }],
			},
		],
		refs: {},
	};
}

function conflict(message: string): Response {
	return Response.json(
		{ error: { message, type: "CommitFailedException", code: 409 } },
		{ status: 409 },
	);
}

export class MemoryCatalog {
	readonly tables: Map<string, TableMetadata>;
	readonly store: MemoryStore;
	/** Commits applied, per table. */
	readonly commits = new Map<string, number>();
	/** Runs before a commit is checked: another writer getting in first. */
	readonly before: Array<(table: string) => void> = [];
	/** Applies a commit, then answers as if it had not: a lost response. */
	loseAnswers = 0;
	/** Runs after a commit whose answer is lost. */
	readonly afterLost: Array<(table: string) => void> = [];
	/** Answers every request for these tables with this status. */
	readonly failing = new Map<string, number>();
	readonly namespaces = new Set<string>();
	/** Where a table made here lives: `<root>/<namespace>/<table>`. */
	readonly root: string;

	constructor(tables: Record<string, TableMetadata>, store: MemoryStore, root = "s3://bucket") {
		this.tables = new Map(Object.entries(tables));
		this.store = store;
		this.root = root;
	}

	current(table: string): Snapshot | null {
		const metadata = this.tables.get(table) as TableMetadata;
		const id = metadata.refs?.main?.["snapshot-id"];
		return metadata.snapshots?.find((s) => s["snapshot-id"] === id) ?? null;
	}

	/** Another writer's append: one more snapshot, carrying the current list on. */
	appendElsewhere(table: string): void {
		const metadata = this.tables.get(table) as TableMetadata;
		const head = this.current(table);
		const id = BigInt(metadata.snapshots?.length ?? 0) + 1_000n;
		const list = `${metadata.location}/metadata/snap-${id}-0-other.avro`;
		const bytes = head ? this.store.objects.get(head["manifest-list"]) : undefined;
		if (bytes) this.store.objects.set(list, bytes);
		this.apply(table, {
			"snapshot-id": id,
			...(head ? { "parent-snapshot-id": head["snapshot-id"] } : {}),
			"sequence-number": (metadata["last-sequence-number"] ?? 0) + 1,
			"timestamp-ms": 1,
			"manifest-list": list,
			summary: { operation: "append" },
		});
	}

	private apply(table: string, snapshot: Snapshot): void {
		const metadata = this.tables.get(table) as TableMetadata;
		this.tables.set(table, {
			...metadata,
			snapshots: [...(metadata.snapshots ?? []), snapshot],
			"last-sequence-number": snapshot["sequence-number"] as number,
			"current-snapshot-id": snapshot["snapshot-id"],
			refs: { main: { "snapshot-id": snapshot["snapshot-id"], type: "branch" } },
		});
	}

	/** A table made through the catalog, as R2 Data Catalog makes one: unpartitioned, version 2. */
	private create(
		namespace: string,
		body: { name: string; schema: TableSchema; properties?: Record<string, string> },
	): Response {
		if (this.tables.has(body.name)) {
			return Response.json(
				{ error: { message: "table exists", type: "AlreadyExistsException", code: 409 } },
				{ status: 409 },
			);
		}
		const metadata = {
			"format-version": 2,
			"table-uuid": crypto.randomUUID(),
			location: `${this.root}/${namespace}/${body.name}`,
			"last-sequence-number": 0,
			"last-column-id": Math.max(0, ...body.schema.fields.map((f) => f.id)),
			"current-snapshot-id": null,
			snapshots: [],
			"current-schema-id": 0,
			schemas: [{ ...body.schema, "schema-id": 0 }],
			"default-spec-id": 0,
			"partition-specs": [{ "spec-id": 0, fields: [] }],
			"last-partition-id": 999,
			"default-sort-order-id": 0,
			"sort-orders": [{ "order-id": 0, fields: [] }],
			properties: body.properties ?? {},
			refs: {},
		} as TableMetadata;
		this.tables.set(body.name, metadata);
		return new Response(
			stringifyJson({
				metadata,
				"metadata-location": `${metadata.location}/metadata/v1.metadata.json`,
			}),
		);
	}

	readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = new URL(String(input));
		const method = init?.method ?? "GET";
		if (url.pathname.endsWith("/v1/config")) return Response.json({ overrides: { prefix: "p" } });
		if (url.pathname.endsWith("/namespaces") && method === "POST") {
			const { namespace } = JSON.parse(String(init?.body)) as { namespace: string[] };
			const name = namespace.join(".");
			if (this.namespaces.has(name))
				return Response.json({ error: { message: "exists", code: 409 } }, { status: 409 });
			this.namespaces.add(name);
			return Response.json({ namespace, properties: {} });
		}
		if (url.pathname.endsWith("/tables") && method === "POST") {
			const namespace = decodeURIComponent(url.pathname.split("/").at(-2) ?? "");
			return this.create(namespace, parseJson(String(init?.body)) as never);
		}
		const table = decodeURIComponent(url.pathname.split("/").at(-1) ?? "");
		const metadata = this.tables.get(table);
		if (!metadata)
			return Response.json(
				{ error: { message: "no such table", type: "NoSuchTableException", code: 404 } },
				{ status: 404 },
			);
		const failing = this.failing.get(table);
		if (failing) return new Response("failing", { status: failing });
		if (method === "DELETE") {
			this.tables.delete(table);
			return new Response(null, { status: 204 });
		}
		if (method === "GET") {
			// As R2 Data Catalog answers: credentials vended beside the metadata.
			return new Response(
				stringifyJson({
					metadata,
					"metadata-location": "m.json",
					config: { "s3.secret-access-key": "SECRET" },
				}),
			);
		}
		for (const hook of this.before.splice(0, 1)) hook(table);
		const body = parseJson(String(init?.body)) as {
			requirements: Array<{
				type: string;
				uuid?: string;
				"snapshot-id"?: bigint | null;
				"current-schema-id"?: number;
				"last-assigned-field-id"?: number;
			}>;
			updates: Array<{
				action: string;
				snapshot?: Snapshot;
				schema?: TableSchema;
				"last-column-id"?: number;
				"schema-id"?: number;
			}>;
		};
		const now = this.tables.get(table) as TableMetadata & { "last-column-id"?: number };
		for (const r of body.requirements) {
			if (r.type === "assert-table-uuid" && r.uuid !== now["table-uuid"]) return conflict("uuid");
			if (
				r.type === "assert-ref-snapshot-id" &&
				r["snapshot-id"] !== (this.current(table)?.["snapshot-id"] ?? null)
			) {
				return conflict("branch main has changed");
			}
			if (
				r.type === "assert-current-schema-id" &&
				r["current-schema-id"] !== now["current-schema-id"]
			)
				return conflict("schema has changed");
			if (
				r.type === "assert-last-assigned-field-id" &&
				r["last-assigned-field-id"] !== now["last-column-id"]
			)
				return conflict("last assigned field id has changed");
		}
		const schemaUpdate = body.updates.find((u) => u.action === "add-schema");
		if (schemaUpdate?.schema) {
			this.tables.set(table, {
				...now,
				schemas: [...now.schemas, schemaUpdate.schema],
				"current-schema-id": schemaUpdate.schema["schema-id"],
				"last-column-id": schemaUpdate["last-column-id"],
			} as TableMetadata);
			this.commits.set(table, (this.commits.get(table) ?? 0) + 1);
			return new Response(stringifyJson({ metadata: this.tables.get(table) }));
		}
		const added = body.updates.find((u) => u.action === "add-snapshot")?.snapshot as Snapshot;
		if ((added["sequence-number"] as number) <= (now["last-sequence-number"] ?? 0))
			return conflict("sequence number");
		this.commits.set(table, (this.commits.get(table) ?? 0) + 1);
		this.apply(table, added);
		if (this.loseAnswers > 0) {
			this.loseAnswers--;
			for (const hook of this.afterLost.splice(0, 1)) hook(table);
			return new Response("upstream timed out", { status: 504 });
		}
		return new Response(stringifyJson({ metadata: this.tables.get(table) }));
	};
}
