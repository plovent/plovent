import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { cloudflareApi, type Installer, type ListedInstall, preflight } from "../cloudflare-api.ts";
import {
	DEPLOYMENT_TAG,
	failure,
	finished,
	type Install,
	releaseOfTags,
	releaseTag,
	tablePartsOf,
	waitingOnYou,
} from "../install.ts";
import {
	advance,
	carryOn,
	currentStep,
	type InstallState,
	installOf,
	newInstall,
	RATE_LIMIT_MS,
} from "./engine.ts";
import { held, HOLD_MS, ready } from "./grant.ts";
import { Installs } from "./installs.ts";
import { revoke, TokenError } from "./oauth.ts";
import {
	filled,
	latestRelease,
	type Release,
	releaseAt,
	type ReleaseStore,
	VERSION,
} from "./release.ts";
import { rest } from "./rest.ts";
import { type Binding, type Kept, nothingMade } from "./steps.ts";
import { DRAIN_MS } from "./update.ts";
import { BATCHES_A_TURN, EMPTIED_A_TURN, uninstall } from "./uninstall.ts";

const ACCOUNT = "a".repeat(32);

/** A release of two tables, its metadata naming what the install makes. */
const RELEASE: Release = {
	version: "test",
	image: "docker.io/plovent/daily@sha256:abc",
	daily: { className: "DailyJob", instanceType: "standard-2" },
	edge: {
		metadata: {
			main_module: "index.js",
			bindings: [
				{ type: "plain_text", name: "PUBLIC_URL", text: "{{url}}" },
				{ type: "json", name: "PROJECTS", json: [{ id: "default", token: "{{projectToken}}" }] },
				{ type: "pipelines", name: "STREAM", stream: "{{stream:STREAM}}" },
				{ type: "pipelines", name: "PERSONS", stream: "{{stream:PERSONS}}" },
				{ type: "queue", name: "INGEST_QUEUE", queue_name: "{{name}}-ingest" },
				{ type: "queue", name: "DESTINATIONS_QUEUE", queue_name: "{{queue}}" },
				{
					type: "analytics_engine",
					name: "PAGE_TALLIES",
					dataset: "{{datasetPrefix}}_page_tallies",
				},
				{ type: "r2_bucket", name: "TABLES", bucket_name: "{{bucket}}" },
				{ type: "service", name: "AUTH", service: "{{authName}}" },
				{
					type: "workflow",
					name: "BATCH_EXPORT_RUNS",
					workflow_name: "{{name}}-batch-exports",
					class_name: "BatchExportRunWorkflow",
				},
			],
			containers: [{ name: "{{name}}-dailyjob", class_name: "DailyJob" }],
			code_update_strategy: { mode: "deferred", max_delay: 300 },
		},
		modules: [{ name: "index.js", key: "edge/index.js" }],
	},
	auth: {
		metadata: {
			main_module: "index.js",
			bindings: [
				{ type: "d1", name: "AUTH_DB", id: "{{database}}" },
				{ type: "service", name: "API", service: "{{name}}", entrypoint: "AuthPages" },
			],
		},
		modules: [{ name: "index.js", key: "auth/index.js" }],
		assets: {
			files: [
				{ name: "/sign-in.html", key: "auth/sign-in.html", hash: "h1", size: 5 },
				{ name: "/app.css", key: "auth/app.css", hash: "h2", size: 3 },
			],
		},
	},
	migrations: [
		{ name: "0001_first.sql", sql: "CREATE TABLE a (id TEXT);" },
		{ name: "0002_second.sql", sql: "CREATE TABLE b (id TEXT);" },
	],
	tables: [
		{
			binding: "STREAM",
			table: "events",
			namespace: "plovent",
			fields: [{ name: "uuid", type: "string", required: true }],
		},
		{
			binding: "PERSONS",
			table: "persons",
			namespace: "plovent",
			fields: [{ name: "id", type: "string", required: true }],
		},
	],
	expiry: [{ id: "recordings-30d", prefix: "recordings/30d/", days: 30 }],
	crons: ["15 * * * *"],
};

/** The release's two tables' streams, sinks and pipelines, as an install of `acme` names them. */
const EVENTS = tablePartsOf("acme", RELEASE.tables[0] as Release["tables"][number]);
const PERSONS = tablePartsOf("acme", RELEASE.tables[1] as Release["tables"][number]);

const store: ReleaseStore = {
	release: async () => RELEASE,
	file: async (key) => new Blob([`content of ${key}`]),
};

const urlOf = (input: RequestInfo | URL) =>
	input instanceof Request ? input.url : input.toString();

interface Call {
	method: string;
	path: string;
	body: unknown;
}

/**
 * Cloudflare, as far as an install asks it: what each call made, kept, so a
 * second run finds it. `refuse` answers a call with an error once, or always.
 */
function fakeCloudflare() {
	const calls: Call[] = [];
	const made = {
		buckets: new Set<string>(),
		/** Each bucket's objects' keys, where a test put any in it. */
		objects: new Map<string, string[]>(),
		lifecycle: new Map<string, { id: string }[]>([["*", [{ id: "default-multipart-abort" }]]]),
		catalogs: new Set<string>(),
		/**
		 * Each catalog's tables and their columns, by `bucket/namespace.table`: kept, as
		 * Cloudflare keeps them, when it's disabled.
		 */
		/** Uploads a sink left half done. */
		uploads: [] as { bucket: string; key: string; uploadId: string }[],
		/** How many keys each `DeleteObjects` R2's S3 API took named. */
		s3Deletes: [] as number[],
		/** Keys a `DeleteObjects` says it could not delete, though Cloudflare's own API can. */
		stuck: new Set<string>(),
		/**
		 * Resource tags, by `type:id`, kept past their piece as Cloudflare keeps
		 * them; `tagged` says when, where a test didn't set them itself.
		 */
		tags: new Map<string, Record<string, string>>(),
		tagged: new Map<string, string>(),
		/** When each bucket or Worker was made, where it was made in the run. */
		born: new Map<string, string>(),
		tables: new Map<string, { id: number; name: string; required: boolean; type: string }[]>(),
		queues: [] as {
			queue_id: string;
			queue_name: string;
			jurisdiction?: string;
			settings?: { message_retention_period?: number };
		}[],
		/** Each queue's consumers, by its id. */
		consumers: [] as {
			consumer_id: string;
			queue_id: string;
			script: string;
			dead_letter_queue?: string | null;
			settings?: Record<string, number>;
		}[],
		databases: [] as { uuid: string; name: string }[],
		migrations: [] as string[],
		tokens: [] as { id: string; name: string; policies: unknown; issued_on?: string }[],
		streams: [] as { id: string; name: string }[],
		sinks: [] as { id: string; name: string; config: Record<string, unknown> }[],
		pipelines: [] as { id: string; name: string; sql: string }[],
		scripts: new Map<string, Record<string, unknown>[]>(),
		/** Each Workflow's script, by its name. */
		workflows: new Map<string, string>(),
		routes: new Set<string>(),
		applications: [] as {
			id: string;
			name: string;
			durable_objects: unknown;
			configuration?: { image?: string };
		}[],
		rollouts: [] as { application: string; image: unknown }[],
		secrets: new Map<string, string[]>(),
		/** Each Worker's versions, uploaded whole or alone, and the shares of its traffic each takes. */
		versions: new Map<string, { id: string; metadata: Record<string, unknown> }[]>(),
		deployed: new Map<string, { version_id: string; percentage: number }[]>(),
		/** Each Worker's secrets by name, kept from upload to upload as `keep_bindings` keeps them. */
		kept: new Map<string, Set<string>>(),
		/** Each Worker's tags, as its upload or its settings set them. */
		scriptTags: new Map<string, string[]>(),
		schedules: new Map<string, string[]>(),
	};
	/** Versions that answer nothing: asked through an override, or once serving. */
	const broken = new Set<string>();
	/** Versions that answer through an override, but nothing once serving. */
	const brokenServing = new Set<string>();
	/** How versions uploaded from now on answer. */
	let uploads: "fine" | "broken" | "broken-serving" = "fine";
	/** The version serving most of a Worker's traffic. */
	const servingOf = (script: string) =>
		[...(made.deployed.get(script) ?? [])].sort((a, b) => b.percentage - a.percentage)[0]
			?.version_id;
	/** A Worker's version, uploaded: its secrets kept, its tags set where it names them. */
	const uploaded = (name: string, metadata: Record<string, unknown>) => {
		const version = { id: id(), metadata };
		if (uploads === "broken") broken.add(version.id);
		if (uploads === "broken-serving") brokenServing.add(version.id);
		made.versions.set(name, [...(made.versions.get(name) ?? []), version]);
		const secrets = made.kept.get(name) ?? new Set<string>();
		for (const binding of (metadata.bindings ?? []) as { type: string; name: string }[])
			if (binding.type === "secret_text") secrets.add(binding.name);
		made.kept.set(name, secrets);
		if (Array.isArray(metadata.tags)) made.scriptTags.set(name, metadata.tags as string[]);
		return version;
	};
	let subdomain: string | null = "acme";
	/** The sign-in without the tag scopes. */
	let tagsRefused = false;
	let next = 0;
	const id = () => `id${++next}`;
	let clock = Date.UTC(2026, 9, 1);
	const now = () => new Date((clock += 1000)).toISOString();
	const exists = (type: string, key: string) =>
		type === "worker"
			? made.scripts.has(key)
			: type === "r2_bucket"
				? made.buckets.has(key)
				: type === "queue"
					? made.queues.some((one) => one.queue_id === key)
					: made.databases.some((one) => one.uuid === key);
	const refusals: {
		path: RegExp;
		method?: string;
		status: number;
		code?: number;
		times: number;
		/** Seconds Cloudflare says to wait, as its rate limit does (`Retry-After`). */
		retryAfter?: number;
	}[] = [];
	let healthy = true;
	/**
	 * How R2's S3 API answers `DeleteObjects`: deleting what it names; refusing
	 * the request, as an API that didn't take it would; or saying it deleted
	 * what it left. And refusals of it, by status, a number of times.
	 */
	let s3Deleting: "fine" | "refused" | "lying" = "fine";
	const s3Refusals: { status: number; code: string; times: number }[] = [];
	const s3Error = (status: number, code: string) =>
		new Response(
			`<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>${code}</Message></Error>`,
			{ status, headers: { "content-type": "application/xml" } },
		);
	const entities = (text: string) =>
		text
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;")
			.replaceAll('"', "&quot;")
			.replaceAll("'", "&apos;")
			.replaceAll("\r", "&#13;");
	const unentities = (text: string) =>
		text
			.replaceAll(/&#(\d+);/gu, (_, code: string) => String.fromCodePoint(Number(code)))
			.replaceAll("&lt;", "<")
			.replaceAll("&gt;", ">")
			.replaceAll("&quot;", '"')
			.replaceAll("&apos;", "'")
			.replaceAll("&amp;", "&");
	/**
	 * Whether an S3 request is signed as AWS Signature Version 4 says, by the
	 * token its credential names: worked out here from the request as sent,
	 * apart from the installer's own signing.
	 */
	const s3Signed = (url: URL, method: string, headers: Headers, body: string, value: string) => {
		const sent =
			/^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/auto\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/u.exec(
				headers.get("authorization") ?? "",
			);
		if (!sent) return false;
		const [, , day = "", names = "", signature] = sent;
		const payload = headers.get("x-amz-content-sha256") ?? "";
		if (
			payload !== "UNSIGNED-PAYLOAD" &&
			payload !== createHash("sha256").update(body).digest("hex")
		)
			return false;
		const query = [...url.searchParams]
			.map(([name, one]) => `${encodeURIComponent(name)}=${encodeURIComponent(one)}`)
			.sort()
			.join("&");
		const canonical = [
			method,
			url.pathname,
			query,
			...names
				.split(";")
				.map((name) => `${name}:${name === "host" ? url.host : headers.get(name)}`),
			"",
			names,
			payload,
		].join("\n");
		const toSign = [
			"AWS4-HMAC-SHA256",
			headers.get("x-amz-date"),
			`${day}/auto/s3/aws4_request`,
			createHash("sha256").update(canonical).digest("hex"),
		].join("\n");
		const secret = createHash("sha256").update(value).digest("hex");
		let key: Buffer = createHmac("sha256", `AWS4${secret}`).update(day).digest();
		for (const part of ["auto", "s3", "aws4_request"])
			key = createHmac("sha256", key).update(part).digest();
		return createHmac("sha256", key).update(toSign).digest("hex") === signature;
	};

	const ok = (result: unknown) => Response.json({ success: true, result, errors: [] });
	const no = (status: number, message: string, code = 1000) =>
		Response.json({ success: false, result: null, errors: [{ code, message }] }, { status });

	const fetcher = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
		const url = new URL(urlOf(input));
		const method = init.method ?? "GET";
		if (url.hostname.endsWith(".workers.dev")) {
			if (!healthy) return new Response("", { status: 404 });
			const script = url.hostname.split(".")[0] ?? "";
			const override = new Headers(init.headers)
				.get("Cloudflare-Workers-Version-Overrides")
				?.match(/^[^=]+="([^"]+)"$/u)?.[1];
			const overridden =
				override && made.deployed.get(script)?.some((one) => one.version_id === override);
			const answering = overridden ? override : servingOf(script);
			if (!overridden && answering && brokenServing.has(answering))
				return new Response("", { status: 500 });
			// The edge Worker answers sign-in through auth's binding, so a broken auth breaks it too.
			const through =
				url.pathname.startsWith("/api/auth") && !override ? servingOf(`${script}-auth`) : undefined;
			if (
				(answering && broken.has(answering)) ||
				(through && (broken.has(through) || brokenServing.has(through)))
			)
				return new Response("", { status: 500 });
			// As the auth Worker does at its own address: everything on to the deployment's.
			if (script.endsWith("-auth"))
				return new Response(null, {
					status: 308,
					headers: {
						Location: `https://${script.slice(0, -"-auth".length)}.acme.workers.dev${url.pathname}`,
					},
				});
			if (url.pathname === "/v0/openapi.json") return Response.json({ openapi: "3.1.0" });
			if (url.pathname === "/v0") return new Response("", { status: 401 });
			if (url.pathname === "/api/auth/jwks") return Response.json({ keys: [] });
			return new Response("", { status: 404 });
		}
		if (url.hostname === `${ACCOUNT}.r2.cloudflarestorage.com`) {
			// R2 over S3: aborting an upload, and deleting objects up to a thousand a call, each
			// signed by a token this bucket's alone.
			const uploadId = url.searchParams.get("uploadId");
			const [, bucket = ""] = url.pathname.split("/");
			const headers = new Headers(init.headers);
			const signed = headers.get("authorization") ?? "";
			const token = made.tokens.find((one) => signed.includes(`Credential=${one.id}/`));
			const scope = JSON.stringify(token?.policies ?? []);
			if (!token || !scope.includes(`_default_${bucket}"`))
				return new Response("", { status: 403 });
			const sent = typeof init.body === "string" ? init.body : "";
			if (!s3Signed(url, method, headers, sent, `value-of-${token.name}`))
				return s3Error(403, "SignatureDoesNotMatch");
			if (method === "POST" && url.searchParams.has("delete") && url.pathname === `/${bucket}`) {
				// As S3 asks of a multi-object delete: the body's MD5, which must be its own.
				const md5 = headers.get("content-md5");
				if (!md5) return s3Error(400, "MissingContentMD5");
				if (md5 !== createHash("md5").update(sent).digest("base64"))
					return s3Error(400, "BadDigest");
				const refusal = s3Refusals.find((one) => one.times > 0);
				if (refusal) {
					refusal.times -= 1;
					return s3Error(refusal.status, refusal.code);
				}
				if (s3Deleting === "refused") return s3Error(501, "NotImplemented");
				if (!sent.includes('<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/">'))
					return s3Error(400, "MalformedXML");
				const keys = [...sent.matchAll(/<Object><Key>([\s\S]*?)<\/Key><\/Object>/gu)].map(
					([, key = ""]) => unentities(key),
				);
				// A document S3 won't take is answered 200, its error the whole of it.
				if (keys.length === 0 || keys.length > 1000) {
					return new Response(
						'<?xml version="1.0" encoding="UTF-8"?><Error><Code>MalformedXML</Code></Error>',
						{ status: 200 },
					);
				}
				made.s3Deletes.push(keys.length);
				const failed = keys.filter((key) => made.stuck.has(key));
				const deleted = new Set(keys.filter((key) => !made.stuck.has(key)));
				const list = made.objects.get(bucket) ?? [];
				if (s3Deleting === "fine")
					list.splice(0, list.length, ...list.filter((key) => !deleted.has(key)));
				// A key that was never there is said deleted, as S3 says it.
				return new Response(
					`<?xml version="1.0" encoding="UTF-8"?>\n<DeleteResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${[
						...deleted,
					]
						.map((key) => `<Deleted><Key>${entities(key)}</Key></Deleted>`)
						.join(
							"",
						)}${failed.map((key) => `<Error><Key>${entities(key)}</Key><Code>InternalError</Code><Message>We encountered an internal error. Please try again.</Message></Error>`).join("")}</DeleteResult>`,
					{ status: 200, headers: { "content-type": "application/xml" } },
				);
			}
			if (init.method !== "DELETE" || !uploadId) return new Response("", { status: 400 });
			const before = made.uploads.length;
			made.uploads = made.uploads.filter((one) => one.uploadId !== uploadId);
			return new Response(null, { status: made.uploads.length < before ? 204 : 404 });
		}
		if (url.hostname === "catalog.cloudflarestorage.com") {
			const [, , bucket = "", ...rest] = url.pathname.split("/");
			const at = rest.join("/");
			if (at === "v1/config")
				return made.catalogs.has(bucket)
					? Response.json({ overrides: { prefix: `warehouse-${bucket}` } })
					: Response.json({ error: { message: "no catalog" } }, { status: 404 });
			let match: RegExpMatchArray | null;
			const method = init.method ?? "GET";
			type Name = { namespace: string[]; name: string };
			type Column = { id: number; name: string; required: boolean; type: string };
			const payload = (typeof init.body === "string" ? JSON.parse(init.body) : {}) as {
				source: Name;
				destination: Name;
				updates: { schema: { fields: Column[] } }[];
			};
			if (at.match(/^v1\/warehouse-[^/]+\/tables\/rename$/u)) {
				const from = `${bucket}/${payload.source.namespace[0]}.${payload.source.name}`;
				const to = `${bucket}/${payload.destination.namespace[0]}.${payload.destination.name}`;
				const fields = made.tables.get(from);
				if (!fields || made.tables.has(to))
					return Response.json({ error: { message: "can't rename" } }, { status: 409 });
				made.tables.delete(from);
				made.tables.set(to, fields);
				return new Response(null, { status: 204 });
			}
			if ((match = at.match(/^v1\/warehouse-[^/]+\/namespaces\/([^/]+)\/tables\/([^/]+)$/u))) {
				const key = `${bucket}/${decodeURIComponent(match[1] ?? "")}.${decodeURIComponent(match[2] ?? "")}`;
				const fields = made.tables.get(key);
				if (!fields) return Response.json({ error: { message: "no table" } }, { status: 404 });
				if (method === "DELETE") {
					made.tables.delete(key);
					return new Response(null, { status: 204 });
				}
				if (method === "POST") {
					// A commit: the stand-in takes the new schema's columns.
					made.tables.set(key, payload.updates[0]?.schema.fields ?? []);
					return Response.json({});
				}
				return Response.json({
					metadata: {
						"current-schema-id": 0,
						"last-column-id": Math.max(...fields.map((field) => field.id)),
						schemas: [{ "schema-id": 0, fields }],
					},
				});
			}
			if ((match = at.match(/^v1\/warehouse-[^/]+\/namespaces\/([^/]+)\/tables$/u))) {
				const prefix = `${bucket}/${decodeURIComponent(match[1] ?? "")}.`;
				return Response.json({
					identifiers: [...made.tables.keys()]
						.filter((one) => one.startsWith(prefix))
						.map((one) => ({ name: one.slice(prefix.length) })),
				});
			}
			if (/^v1\/warehouse-[^/]+\/namespaces\/[^/]+$/u.test(at))
				return new Response(null, { status: 204 });
			return Response.json({ error: { message: `the stand-in has no ${at}` } }, { status: 404 });
		}
		// The account has no domains here: nothing serves capture from one.
		if (url.pathname.startsWith("/client/v4/zones"))
			return Response.json({ success: true, errors: [], result: [] });
		const path = url.pathname.replace(`/client/v4/accounts/${ACCOUNT}`, "");
		const body =
			typeof init.body === "string"
				? (JSON.parse(init.body) as Record<string, unknown>)
				: init.body instanceof FormData
					? init.body
					: undefined;
		calls.push({ method, path: path + url.search, body });
		const refusal = refusals.find(
			(one) => one.times > 0 && one.path.test(path) && (!one.method || one.method === method),
		);
		if (refusal) {
			refusal.times -= 1;
			const answer = no(refusal.status, "refused", refusal.code);
			if (refusal.retryAfter !== undefined)
				answer.headers.set("retry-after", String(refusal.retryAfter));
			return answer;
		}
		const json = body as Record<string, unknown>;
		let match: RegExpMatchArray | null;

		// What uninstalling removes.
		if (method === "DELETE") {
			const gone = (removed: boolean) => (removed ? ok({}) : no(404, "not found"));
			const without = <T>(list: T[], keep: (one: T) => boolean) => {
				const before = list.length;
				const left = list.filter(keep);
				list.splice(0, list.length, ...left);
				return before !== left.length;
			};
			if ((match = path.match(/^\/r2\/buckets\/([^/]+)\/objects\/(.+)$/u))) {
				const key = decodeURIComponent(match[2] ?? "");
				return gone(without(made.objects.get(match[1] ?? "") ?? [], (one) => one !== key));
			}
			if ((match = path.match(/^\/r2\/buckets\/([^/]+)$/u))) {
				// An upload left half done keeps a bucket, though no listing of objects shows it.
				if (
					made.uploads.some((one) => one.bucket === match?.[1]) ||
					(made.objects.get(match[1] ?? "") ?? []).length > 0
				)
					return no(409, "The bucket you tried to delete is not empty", 10008);
				return gone(made.buckets.delete(match[1] ?? ""));
			}
			if ((match = path.match(/^\/workers\/scripts\/([^/]+)$/u))) {
				// As Cloudflare does, even forced: a queue's consumer goes with its queue first.
				if (made.consumers.some((one) => one.script === match?.[1]))
					return no(403, "Cannot delete this Worker as it is a consumer for a Queue.", 10064);
				return gone(made.scripts.delete(match[1] ?? ""));
			}
			if ((match = path.match(/^\/containers\/applications\/([^/]+)$/u)))
				return gone(without(made.applications, (one) => one.id !== match?.[1]));
			if ((match = path.match(/^\/queues\/[^/]+\/consumers\/([^/]+)$/u)))
				return gone(without(made.consumers, (one) => one.consumer_id !== match?.[1]));
			if ((match = path.match(/^\/queues\/([^/]+)$/u))) {
				const queue = made.queues.find((one) => one.queue_id === match?.[1]);
				const binds = [...made.scripts.values()].some((uploads) =>
					((uploads.at(-1)?.bindings ?? []) as { type: string; queue_name?: string }[]).some(
						(binding) => binding.type === "queue" && binding.queue_name === queue?.queue_name,
					),
				);
				if (binds)
					return no(
						400,
						"Cannot delete queue that is still referenced by a binding in a Worker.",
						11005,
					);
				// A dead-letter queue goes after the consumer that names it.
				if (made.consumers.some((one) => one.dead_letter_queue === queue?.queue_name))
					return no(400, "Cannot delete a queue that a consumer uses as its dead letter queue.");
				return gone(without(made.queues, (one) => one.queue_id !== match?.[1]));
			}
			if ((match = path.match(/^\/d1\/database\/([^/]+)$/u)))
				return gone(without(made.databases, (one) => one.uuid !== match?.[1]));
			if ((match = path.match(/^\/pipelines\/v1\/(streams|sinks|pipelines)\/([^/]+)$/u))) {
				const list = made[match[1] as "streams" | "sinks" | "pipelines"] as { id: string }[];
				return gone(without(list, (one) => one.id !== match?.[2]));
			}
		}
		if ((match = path.match(/^\/basin-catalog\/([^/]+)\/disable$/u)))
			// As Cloudflare answers it: yes with no body at all.
			return made.catalogs.delete(match[1] ?? "")
				? new Response(null, { status: 204 })
				: no(404, "no catalog");
		if ((match = path.match(/^\/r2\/buckets\/([^/]+)\/objects$/u)))
			return ok(
				(made.objects.get(match[1] ?? "") ?? [])
					.slice(0, Number(url.searchParams.get("per_page") ?? 20))
					.map((key) => ({ key })),
			);
		if ((match = path.match(/^\/r2\/buckets\/([^/]+)\/uploads$/u)))
			return ok(made.uploads.filter((one) => one.bucket === match?.[1]));
		if ((match = path.match(/^\/r2\/buckets\/([^/]+)$/u)))
			return made.buckets.has(match[1] ?? "")
				? ok({
						name: match[1],
						creation_date: made.born.get(`r2_bucket:${match[1]}`) ?? "2026-01-01T00:00:00Z",
					})
				: no(404, "no bucket", 10006);
		if (path === "/r2/buckets" && method === "POST") {
			made.buckets.add(String(json.name));
			made.born.set(`r2_bucket:${String(json.name)}`, now());
			return ok({ name: json.name });
		}
		if ((match = path.match(/^\/r2\/buckets\/([^/]+)\/lifecycle$/u))) {
			if (method === "GET")
				return ok({ rules: made.lifecycle.get(match[1] ?? "") ?? made.lifecycle.get("*") });
			made.lifecycle.set(match[1] ?? "", json.rules as { id: string }[]);
			return ok({});
		}
		if ((match = path.match(/^\/basin-catalog\/([^/]+)$/u)))
			return made.catalogs.has(match[1] ?? "") ? ok({ status: "active" }) : no(404, "no catalog");
		if ((match = path.match(/^\/basin-catalog\/([^/]+)\/enable$/u))) {
			made.catalogs.add(match[1] ?? "");
			return ok({ name: "warehouse" });
		}
		if (/^\/basin-catalog\/[^/]+\/(credential|maintenance-configs)$/u.test(path)) return ok({});
		if (path === "/queues")
			if (method === "GET")
				return ok(made.queues.filter((one) => one.queue_name === url.searchParams.get("name")));
			else {
				const queue = {
					queue_id: id(),
					queue_name: String(json.queue_name),
					...(typeof json.jurisdiction === "string" ? { jurisdiction: json.jurisdiction } : {}),
					...(json.settings
						? { settings: json.settings as { message_retention_period?: number } }
						: {}),
				};
				made.queues.push(queue);
				return ok(queue);
			}
		// As Cloudflare refuses it: a consumer naming dead letters' queue that isn't there.
		const namesNoQueue = () =>
			typeof json?.dead_letter_queue === "string" &&
			!made.queues.some((one) => one.queue_name === json.dead_letter_queue);
		if ((match = path.match(/^\/queues\/[^/]+\/consumers\/([^/]+)$/u)) && method === "PUT") {
			const consumer = made.consumers.find((one) => one.consumer_id === match?.[1]);
			if (!consumer) return no(404, "no consumer");
			if (namesNoQueue()) return no(400, "The dead letter queue does not exist", 11003);
			consumer.dead_letter_queue = json.dead_letter_queue as string | null;
			consumer.settings = json.settings as Record<string, number>;
			return ok({});
		}
		if ((match = path.match(/^\/queues\/([^/]+)\/consumers$/u)))
			if (method === "GET") return ok(made.consumers.filter((one) => one.queue_id === match?.[1]));
			else {
				if (namesNoQueue()) return no(400, "The dead letter queue does not exist", 11003);
				made.consumers.push({
					consumer_id: id(),
					queue_id: match[1] ?? "",
					script: String(json.script_name),
					dead_letter_queue: json.dead_letter_queue as string | null,
					settings: json.settings as Record<string, number>,
				});
				return ok({});
			}
		if (path === "/d1/database")
			if (method === "GET")
				return ok(made.databases.filter((one) => one.name === url.searchParams.get("name")));
			else {
				const database = { uuid: id(), name: String(json.name) };
				made.databases.push(database);
				return ok(database);
			}
		if (/^\/d1\/database\/[^/]+\/query$/u.test(path)) {
			const sql = String(json.sql);
			if (sql.startsWith("SELECT"))
				return ok([{ results: made.migrations.map((name) => ({ name })) }]);
			const applied = sql.match(/values \('([^']+)'\)/u)?.[1];
			if (applied) made.migrations.push(applied);
			return ok([{ results: [] }]);
		}
		if (path === "/tokens/permission_groups")
			return ok(
				[
					// As Cloudflare names them since Basin; the old names are asked for after.
					"Basin Catalog Write",
					"Workers R2 Storage Write",
					"Basin SQL Read",
					"Account Analytics Read",
					"Analytics Read",
					"Individual Workers Editor",
					"Workers R2 Storage Bucket Item Write",
				].map((name, i) => ({ id: `group${i}`, name })),
			);
		if (path === "/tokens" && method === "GET") {
			// A page at a time, as Cloudflare lists them: 20 unless asked for more, 50 at most.
			const per = Math.min(50, Number(url.searchParams.get("per_page") ?? 20));
			const page = Number(url.searchParams.get("page") ?? 1);
			return ok(made.tokens.slice((page - 1) * per, page * per));
		}
		if (path === "/tokens" && method === "POST") {
			const token = {
				id: id(),
				name: String(json.name),
				policies: json.policies,
				issued_on: now(),
			};
			made.tokens.push(token);
			return ok({ id: token.id, value: `value-of-${token.name}` });
		}
		if ((match = path.match(/^\/tokens\/([^/]+)$/u)) && method === "DELETE") {
			made.tokens = made.tokens.filter((one) => one.id !== match?.[1]);
			return ok({});
		}
		if ((match = path.match(/^\/pipelines\/v1\/(streams|sinks|pipelines)$/u))) {
			const kind = match[1] as "streams" | "sinks" | "pipelines";
			const list = made[kind] as { id: string; name: string }[];
			if (method === "GET") {
				const name = url.searchParams.get("name");
				return ok(name ? list.filter((one) => one.name === name) : list);
			}
			if (kind === "sinks") {
				// No sink for a table there already; its own it makes at its first write (`write`).
				const config = json.config as { bucket: string; namespace: string; table_name: string };
				if (made.tables.has(`${config.bucket}/${config.namespace}.${config.table_name}`))
					return no(422, "writing to existing Catalog tables is not yet supported", 1012);
			}
			const thing = { ...json, id: id(), name: String(json.name), created_at: now() };
			list.push(thing as never);
			return ok(thing);
		}
		if (path === "/tags") {
			if (tagsRefused) return no(403, "Authentication error", 10000);
			if (method === "GET") {
				const key = `${url.searchParams.get("resource_type")}:${url.searchParams.get("resource_id")}`;
				const tags = made.tags.get(key);
				// Anything, there or not, tagged or not, answers: never tagged, with none.
				return ok(tags ? { tags, tags_updated_at: made.tagged.get(key) ?? now() } : { tags: {} });
			}
			const { resource_type, resource_id, tags } = json as {
				resource_type: string;
				resource_id: string;
				tags: Record<string, string>;
			};
			if (!exists(resource_type, resource_id)) return no(404, "Resource not found", 1008);
			made.tags.set(`${resource_type}:${resource_id}`, tags);
			made.tagged.set(`${resource_type}:${resource_id}`, now());
			return ok({ tags });
		}
		if (path === "/workers/subdomain")
			return subdomain ? ok({ subdomain }) : no(404, "no subdomain", 10007);
		if ((match = path.match(/^\/workers\/scripts\/([^/]+)$/u)) && method === "PUT") {
			const form = body as FormData;
			const metadata = JSON.parse(await (form.get("metadata") as Blob).text()) as Record<
				string,
				unknown
			>;
			const name = match[1] ?? "";
			if (!made.scripts.has(name)) made.born.set(`worker:${name}`, now());
			made.scripts.set(name, [...(made.scripts.get(name) ?? []), metadata]);
			const version = uploaded(name, metadata);
			made.deployed.set(name, [{ version_id: version.id, percentage: 100 }]);
			return ok({ id: name });
		}
		if ((match = path.match(/^\/workers\/scripts\/([^/]+)\/versions$/u)) && method === "POST") {
			const form = body as FormData;
			const metadata = JSON.parse(await (form.get("metadata") as Blob).text()) as Record<
				string,
				unknown
			>;
			const name = match[1] ?? "";
			if (!made.scripts.has(name))
				return no(404, "This Worker does not exist on your account.", 10007);
			// A deployment carries it, not a version: Cloudflare says so.
			if ("code_update_strategy" in metadata)
				return no(400, '"code_update_strategy" is not supported by this endpoint', 10021);
			// As Cloudflare refuses a version that adds or removes a Durable Object class.
			const classes = (meta: Record<string, unknown> | undefined) =>
				Object.keys((meta?.exports ?? {}) as object)
					.sort()
					.join();
			const serving = made.versions.get(name)?.find((one) => one.id === servingOf(name));
			if (classes(serving?.metadata) !== classes(metadata))
				return no(
					400,
					"A version can't add or delete a Durable Object class: deploy it whole",
					10211,
				);
			made.scripts.set(name, [...(made.scripts.get(name) ?? []), metadata]);
			return ok({ id: uploaded(name, metadata).id });
		}
		if ((match = path.match(/^\/workers\/scripts\/([^/]+)\/deployments$/u))) {
			const name = match[1] ?? "";
			if (method === "GET")
				return ok({ deployments: [{ versions: made.deployed.get(name) ?? [] }] });
			const versions = json.versions as { version_id: string; percentage: number }[];
			if (versions.reduce((sum, one) => sum + one.percentage, 0) !== 100)
				return no(400, "The percentages must add up to 100");
			made.deployed.set(name, versions);
			return ok({ id: id() });
		}
		if ((match = path.match(/^\/workers\/scripts\/([^/]+)\/script-settings$/u))) {
			made.scriptTags.set(match[1] ?? "", json.tags as string[]);
			return ok({});
		}
		if ((match = path.match(/^\/workers\/scripts\/([^/]+)\/schedules$/u))) {
			made.schedules.set(
				match[1] ?? "",
				(body as unknown as { cron: string }[]).map((one) => one.cron),
			);
			return ok({});
		}
		if ((match = path.match(/^\/workers\/scripts\/([^/]+)\/secrets$/u)) && method === "GET")
			return ok(
				[...(made.kept.get(match[1] ?? "") ?? [])].map((name) => ({ name, type: "secret_text" })),
			);
		if ((match = path.match(/^\/workers\/workers\/([^/]+)$/u)) && method === "GET")
			return made.scripts.has(match[1] ?? "")
				? ok({
						name: match[1],
						created_on: made.born.get(`worker:${match[1]}`) ?? "2026-01-01T00:00:00Z",
					})
				: no(404, "This Worker does not exist on your account.", 10007);
		if ((match = path.match(/^\/workers\/scripts\/([^/]+)\/settings$/u)) && method === "GET") {
			const name = match[1] ?? "";
			if (!made.scripts.has(name))
				return no(404, "This Worker does not exist on your account.", 10007);
			const serving = made.versions.get(name)?.find((one) => one.id === servingOf(name));
			// As Cloudflare says them: a stream's binding names it `pipeline`; a secret, no value.
			const bindings = ((serving?.metadata.bindings ?? []) as Record<string, unknown>[]).flatMap(
				(binding) =>
					binding.type === "secret_text"
						? []
						: binding.type === "pipelines"
							? [{ type: "pipelines", name: binding.name, pipeline: binding.stream }]
							: [binding],
			);
			return ok({
				bindings: [
					...bindings,
					...[...(made.kept.get(name) ?? [])].map((secret) => ({
						type: "secret_text",
						name: secret,
					})),
				],
			});
		}
		if (path === "/workers/scripts" && method === "GET")
			return ok(
				[...made.scripts.keys()].map((name) => ({
					id: name,
					tag: `tag-of-${name}`,
					tags: made.scriptTags.get(name) ?? [],
					exports:
						made.versions.get(name)?.find((one) => one.id === servingOf(name))?.metadata.exports ??
						null,
				})),
			);
		if (/^\/workers\/scripts\/[^/]+\/assets-upload-session$/u.test(path))
			return ok({ jwt: "session-jwt", buckets: [["h1"], ["h2"]] });
		if (path === "/workers/assets/upload") return ok({ jwt: "done-jwt" });
		if ((match = path.match(/^\/workers\/scripts\/([^/]+)\/subdomain$/u))) {
			if (method === "GET") return ok({ enabled: made.routes.has(match[1] ?? "") });
			made.routes.add(match[1] ?? "");
			return ok({});
		}
		if ((match = path.match(/^\/workers\/scripts\/([^/]+)\/secrets-bulk$/u))) {
			made.secrets.set(match[1] ?? "", Object.keys((json.secrets ?? {}) as object));
			return ok({});
		}
		if (path === "/workflows")
			return ok([...made.workflows].map(([name, script]) => ({ name, script_name: script })));
		if ((match = path.match(/^\/workflows\/([^/]+)$/u))) {
			if (method === "DELETE") made.workflows.delete(match[1] ?? "");
			else made.workflows.set(match[1] ?? "", String(json.script_name));
			return ok({});
		}
		if (path === "/workers/durable_objects/namespaces")
			return ok(
				made.scripts.has("acme")
					? [
							{ id: "ns-person", script: "acme", class: "PersonDO" },
							{ id: "ns-daily", script: "acme", class: "DailyJob" },
						]
					: [],
			);
		if ((match = path.match(/^\/containers\/applications\/([^/]+)\/rollouts$/u))) {
			made.rollouts.push({
				application: match[1] ?? "",
				image: (json.target_configuration as { image?: string }).image,
			});
			return ok({ id: id() });
		}
		if ((match = path.match(/^\/containers\/applications\/([^/]+)$/u))) {
			const application = made.applications.find((one) => one.id === match?.[1]);
			if (!application) return no(404, "no application");
			if (method === "PATCH")
				application.configuration = {
					...application.configuration,
					...(json.configuration as object),
				};
			return ok(application);
		}
		if (path === "/containers/applications")
			if (method === "GET") return ok(made.applications);
			else {
				const application = {
					id: id(),
					name: String(json.name),
					durable_objects: json.durable_objects,
					configuration: json.configuration as { image?: string },
				};
				made.applications.push(application);
				return ok(application);
			}
		return no(404, `the stand-in has no ${method} ${path}`);
	};

	const stand = {
		/** As Workers' own: called as another object's method, as a step's context's, it refuses. */
		fetch: function (this: unknown, input: RequestInfo | URL, init?: RequestInit) {
			if (this !== undefined && this !== globalThis && this !== stand)
				throw new TypeError("Illegal invocation: function called with incorrect `this` reference.");
			return fetcher(input, init);
		} as typeof fetch,
		calls,
		made,
		refuse: (
			path: RegExp,
			status: number,
			options: { times?: number; method?: string; code?: number; retryAfter?: number } = {},
		) => refusals.push({ path, status, times: options.times ?? Infinity, ...options }),
		/** Each sink's first write: its table made where there is none, as its stream's columns. */
		write: () => {
			const types: Record<string, string> = {
				string: "string",
				int64: "long",
				timestamp: "timestamp",
			};
			for (const sink of made.sinks as unknown as {
				name: string;
				config: { bucket: string; namespace: string; table_name: string };
			}[]) {
				const key = `${sink.config.bucket}/${sink.config.namespace}.${sink.config.table_name}`;
				if (made.tables.has(key)) continue;
				const stream = (
					made.streams as {
						name: string;
						schema?: { fields: { name: string; type: string; required?: boolean }[] };
					}[]
				).find((one) => `${one.name}_sink` === sink.name);
				made.tables.set(key, [
					{ id: 1, name: "__ingest_ts", required: true, type: "timestamp" },
					...(stream?.schema?.fields ?? []).map((field, i) => ({
						id: i + 2,
						name: field.name,
						required: field.required ?? false,
						type: types[field.type] ?? field.type,
					})),
				]);
			}
		},
		setHealthy: (value: boolean) => {
			healthy = value;
		},
		setSubdomain: (value: string | null) => {
			subdomain = value;
		},
		refuseTags: () => {
			tagsRefused = true;
		},
		/** How versions uploaded from now on answer. */
		uploadsAnswer: (how: typeof uploads) => {
			uploads = how;
		},
		/** How R2's S3 API answers `DeleteObjects` from now on. */
		s3Deletes: (how: typeof s3Deleting) => {
			s3Deleting = how;
		},
		/** Its next `times` answers to `DeleteObjects`: this status and S3 error code. */
		s3Refuse: (status: number, code: string, times = 1) => {
			s3Refusals.push({ status, code, times });
		},
		servingOf,
	};
	return stand;
}

/** Runs an install's turns as its alarm would, the clock jumping to each, until it stops. */
async function run(
	state: InstallState,
	cloudflare: ReturnType<typeof fakeCloudflare>,
	options: {
		kept?: Kept;
		mayMakeTokens?: boolean;
		clock?: { now: number };
		release?: Release;
		store?: ReleaseStore;
	} = {},
) {
	const kept = options.kept ?? {};
	const clock = options.clock ?? { now: 0 };
	let turns = 0;
	for (;;) {
		const next = await advance(
			state,
			{
				api: rest("token", ACCOUNT, cloudflare.fetch),
				install: { id: state.id, name: state.name, location: state.location },
				release: options.release ?? RELEASE,
				store: options.store ?? store,
				kept,
				mayMakeTokens: options.mayMakeTokens ?? true,
				save: async () => {},
				fetch: cloudflare.fetch,
			},
			() => clock.now,
		);
		turns += 1;
		if (next === null || turns > 500) return { kept, turns };
		clock.now = Math.max(clock.now, next);
	}
}

const begin = () =>
	newInstall({
		id: "install-1",
		accountId: ACCOUNT,
		name: "acme",
		location: "eu",
		release: "https://releases.example/test/",
		made: nothingMade(),
		now: 0,
	});

describe("an install, against a stand-in Cloudflare", () => {
	it("waits for the person to let it make tokens, then makes all of it", async () => {
		const cloudflare = fakeCloudflare();
		const state = begin();
		const kept: Kept = {};
		await run(state, cloudflare, { kept, mayMakeTokens: false });
		expect(waitingOnYou(installOf(state))?.id).toBe("tokens");
		expect(currentStep(state)).toBe("tokens");
		// Made before the tokens: the bucket with its catalog, the queue, the database.
		expect([...cloudflare.made.buckets]).toEqual(["acme-events"]);
		expect([...cloudflare.made.catalogs]).toEqual(["acme-events"]);
		expect(cloudflare.made.migrations).toEqual(["0001_first.sql", "0002_second.sql"]);
		expect(cloudflare.made.tokens).toEqual([]);

		expect(carryOn(state, 0)).toBe(true);
		await run(state, cloudflare, { kept });
		const install = installOf(state);
		expect(finished(install)).toBe(true);
		expect(install.url).toBe("https://acme.acme.workers.dev");

		// The bucket's expiry rules join Cloudflare's own.
		expect(cloudflare.made.lifecycle.get("acme-events")?.map((rule) => rule.id)).toEqual([
			"default-multipart-abort",
			"recordings-30d",
		]);
		expect(cloudflare.made.tokens.map((token) => token.name)).toEqual([
			"acme-tables",
			"acme-analytics",
			"acme-updates",
		]);
		expect(cloudflare.made.streams.map((one) => one.name)).toEqual([EVENTS.stream, PERSONS.stream]);
		expect(cloudflare.made.sinks[0]?.config).toMatchObject({
			bucket: "acme-events",
			table_name: "events",
			token: "value-of-acme-tables",
			rolling_policy: { interval_seconds: 300 },
		});
		expect(cloudflare.made.pipelines[1]?.sql).toBe(
			`INSERT INTO ${PERSONS.sink} SELECT id FROM ${PERSONS.stream};`,
		);

		// The edge Worker without its auth binding, auth, then the edge again with it.
		const edge = cloudflare.made.scripts.get("acme") ?? [];
		const auth = cloudflare.made.scripts.get("acme-auth") ?? [];
		expect(edge).toHaveLength(2);
		const names = (metadata: Record<string, unknown> | undefined) =>
			((metadata?.bindings ?? []) as { name: string }[]).map((binding) => binding.name);
		expect(names(edge[0])).not.toContain("AUTH");
		expect(names(edge[1])).toContain("AUTH");
		expect(names(edge[1])).toEqual(
			expect.arrayContaining(["ADMIN_TOKEN", "R2_SQL_TOKEN", "ACCOUNT_ANALYTICS_TOKEN"]),
		);
		// Found again by its tag, which says the release it runs, and its hourly sweep scheduled.
		expect(edge[1]?.tags).toEqual(["plovent:deployment", "plovent-release-test"]);
		expect(cloudflare.made.schedules.get("acme")).toEqual(["15 * * * *"]);
		// Installed in the EU: its objects kept there, and the privacy notice saying so.
		const vars = Object.fromEntries(
			((edge[1]?.bindings ?? []) as { type: string; name: string; text?: string }[])
				.filter((binding) => binding.type === "plain_text")
				.map((binding) => [binding.name, binding.text]),
		);
		expect(vars.JURISDICTION).toBe("eu");
		// Every queue made in it, as a queue is given a jurisdiction only when it is made.
		expect(
			cloudflare.made.queues.map(({ queue_name, jurisdiction }) => [queue_name, jurisdiction]),
		).toEqual([
			["acme-ingest", "eu"],
			["acme-ingest-urgent", "eu"],
			["acme-ingest-dlq", "eu"],
			["acme-destinations", "eu"],
			["acme-destinations-dlq", "eu"],
		]);
		// Dead letters kept 14 days, the longest Queues keeps a message; the others as Queues keeps them.
		expect(cloudflare.made.queues.map((one) => one.settings)).toEqual([
			undefined,
			undefined,
			{ message_retention_period: 1_209_600 },
			undefined,
			{ message_retention_period: 1_209_600 },
		]);
		expect(vars.DATA_LOCATION).toBe(
			"Western Europe for the tables (R2 location hint weur, best effort), and the EU for everything else (Cloudflare's eu jurisdiction for Durable Objects)",
		);
		// Filled with what this install made, and nothing of the account the release came from.
		const bindings = edge[1]?.bindings as Record<string, unknown>[];
		expect(bindings.find((binding) => binding.name === "STREAM")?.stream).toBe(
			cloudflare.made.streams[0]?.id,
		);
		expect(bindings.find((binding) => binding.name === "PUBLIC_URL")?.text).toBe(
			"https://acme.acme.workers.dev",
		);
		expect(JSON.stringify(edge[1])).not.toContain("{{");
		expect(auth[0]?.assets).toEqual({ jwt: "done-jwt" });
		expect(((auth[0]?.bindings ?? []) as Record<string, unknown>[])[0]?.id).toBe(
			cloudflare.made.databases[0]?.uuid,
		);

		expect([...cloudflare.made.workflows.keys()]).toEqual(["acme-batch-exports"]);
		// The edge Worker consumes the queues: ingest's sending what it gave up on to its dead letters,
		// which it keeps in the bucket (dead-letters.ts).
		const queueNamed = (queueId: string) =>
			cloudflare.made.queues.find((one) => one.queue_id === queueId)?.queue_name;
		expect(
			cloudflare.made.consumers.map(({ queue_id, script, dead_letter_queue, settings }) => ({
				queue: queueNamed(queue_id),
				script,
				dead_letter_queue,
				settings,
			})),
		).toEqual([
			{
				queue: "acme-ingest",
				script: "acme",
				dead_letter_queue: "acme-ingest-dlq",
				settings: { batch_size: 100, max_retries: 20, max_wait_time_ms: 1000 },
			},
			// Its exceptions ahead of the rest: 25 at a time, delivered without waiting.
			{
				queue: "acme-ingest-urgent",
				script: "acme",
				dead_letter_queue: "acme-ingest-dlq",
				settings: { batch_size: 25, max_retries: 20, max_wait_time_ms: 0 },
			},
			// An hour between tries where the Worker never answered: no queue stands behind it.
			{
				queue: "acme-ingest-dlq",
				script: "acme",
				dead_letter_queue: null,
				settings: { batch_size: 100, max_retries: 100, max_wait_time_ms: 5000, retry_delay: 3600 },
			},
			// The destinations queue's dead letters first, then its own consumer, which names them.
			{
				queue: "acme-destinations-dlq",
				script: "acme",
				dead_letter_queue: null,
				settings: { batch_size: 100, max_retries: 100, max_wait_time_ms: 5000, retry_delay: 3600 },
			},
			{
				queue: "acme-destinations",
				script: "acme",
				dead_letter_queue: "acme-destinations-dlq",
				settings: { batch_size: 100, max_retries: 5, max_wait_time_ms: 2000 },
			},
		]);
		// Its dead letters' queue is made with the queues, before the Worker's first upload, and
		// both consumers after it: Cloudflare refuses one naming a queue that isn't there.
		const at = (which: (call: Call) => boolean) => cloudflare.calls.findIndex(which);
		const queued = at(
			(call) =>
				call.method === "POST" &&
				call.path === "/queues" &&
				(call.body as { queue_name?: string }).queue_name === "acme-destinations-dlq",
		);
		const uploaded = at(
			(call) => call.method === "PUT" && call.path.startsWith("/workers/scripts/acme?"),
		);
		const consumerOf = (queue: string) =>
			at(
				(call) =>
					call.method === "POST" &&
					call.path ===
						`/queues/${cloudflare.made.queues.find((one) => one.queue_name === queue)?.queue_id}/consumers`,
			);
		expect(queued).toBeGreaterThan(-1);
		expect(queued).toBeLessThan(uploaded);
		expect(uploaded).toBeLessThan(consumerOf("acme-destinations-dlq"));
		expect(consumerOf("acme-destinations-dlq")).toBeLessThan(consumerOf("acme-destinations"));
		// The queue its capture sends to, bound by the name the install gave it.
		expect(bindings.find((binding) => binding.name === "INGEST_QUEUE")?.queue_name).toBe(
			"acme-ingest",
		);
		// Pages served, in a dataset of its own, named as a table's (`partsOf`'s `datasets`).
		expect(bindings.find((binding) => binding.name === "PAGE_TALLIES")?.dataset).toBe(
			"acme_page_tallies",
		);
		expect([...cloudflare.made.routes]).toEqual(["acme", "acme-auth"]);
		expect(cloudflare.made.applications).toEqual([
			expect.objectContaining({
				name: "acme-dailyjob",
				durable_objects: { namespace_id: "ns-daily" },
			}),
		]);
		expect(cloudflare.made.secrets.get("acme")).toEqual(["UPDATE_TOKEN"]);
		// The update token opens the two Workers alone, each named by its tag under the account.
		expect(cloudflare.made.tokens.find((token) => token.name === "acme-updates")?.policies).toEqual(
			[
				expect.objectContaining({
					resources: {
						[`com.cloudflare.api.account.${ACCOUNT}`]: {
							"com.cloudflare.edge.worker.script.tag-of-acme": "*",
							"com.cloudflare.edge.worker.script.tag-of-acme-auth": "*",
						},
					},
				}),
			],
		);
		expect(kept.secrets?.ADMIN_TOKEN).toMatch(/^[0-9a-f]{64}$/u);
		expect(kept.projectToken).toMatch(/^phc_[A-Za-z0-9]{32}$/u);
	});

	it("run again from nothing noted, makes nothing twice", async () => {
		const cloudflare = fakeCloudflare();
		const first = begin();
		await run(first, cloudflare);
		const before = structuredClone({
			queues: cloudflare.made.queues,
			databases: cloudflare.made.databases,
			streams: cloudflare.made.streams,
			sinks: cloudflare.made.sinks,
			pipelines: cloudflare.made.pipelines,
			applications: cloudflare.made.applications,
			consumers: cloudflare.made.consumers,
		});
		const again = begin();
		// But the tokens it began: noted before each is made, so a try that stopped finds them its own.
		again.made.tokensBegun = first.made.tokensBegun;
		await run(again, cloudflare);
		expect(finished(installOf(again))).toBe(true);
		expect({
			queues: cloudflare.made.queues,
			databases: cloudflare.made.databases,
			streams: cloudflare.made.streams,
			sinks: cloudflare.made.sinks,
			pipelines: cloudflare.made.pipelines,
			applications: cloudflare.made.applications,
			consumers: cloudflare.made.consumers,
		}).toEqual(before);
		// Tokens whose values were never kept are made again, the old ones gone.
		expect(cloudflare.made.tokens.map((token) => token.name).sort()).toEqual([
			"acme-analytics",
			"acme-tables",
			"acme-updates",
		]);
	});

	it("tries again while Cloudflare is busy, waiting longer each time", async () => {
		const cloudflare = fakeCloudflare();
		cloudflare.refuse(/^\/r2\/buckets$/u, 503, { times: 2 });
		const clock = { now: 0 };
		await run(begin(), cloudflare, { clock });
		expect(cloudflare.calls.filter((call) => call.path === "/r2/buckets")).toHaveLength(3);
		expect(clock.now).toBeGreaterThanOrEqual(2000 + 4000);
	});

	it("puts every rule its release lists on the bucket, beside Cloudflare's own", async () => {
		const cloudflare = fakeCloudflare();
		const release: Release = {
			...RELEASE,
			expiry: [
				...RELEASE.expiry,
				{ id: "destinations-dead", prefix: "destinations/dead/", days: 90 },
				{ id: "destinations-spill", prefix: "destinations/spill/", days: 19 },
			],
		};
		const state = begin();
		await run(state, cloudflare, { release });
		expect(finished(installOf(state))).toBe(true);
		expect(
			(
				cloudflare.made.lifecycle.get("acme-events") as {
					id: string;
					conditions?: { prefix: string };
					deleteObjectsTransition?: { condition: { maxAge: number } };
				}[]
			).map((rule) => [
				rule.id,
				rule.conditions?.prefix,
				rule.deleteObjectsTransition?.condition.maxAge,
			]),
		).toEqual([
			["default-multipart-abort", undefined, undefined],
			["recordings-30d", "recordings/30d/", 30 * 86_400],
			["destinations-dead", "destinations/dead/", 90 * 86_400],
			["destinations-spill", "destinations/spill/", 19 * 86_400],
		]);
	});

	it("waits out Cloudflare's rate limit for as long as it says, however often, rather than count tries", async () => {
		const cloudflare = fakeCloudflare();
		// Ten refusals: more than a step's tries, which together are shorter than the limit lasts.
		cloudflare.refuse(/^\/r2\/buckets$/u, 429, { times: 10, retryAfter: 45 });
		const clock = { now: 0 };
		const state = begin();
		await run(state, cloudflare, { clock });
		expect(finished(installOf(state))).toBe(true);
		expect(cloudflare.calls.filter((call) => call.path === "/r2/buckets")).toHaveLength(11);
		expect(clock.now).toBeGreaterThanOrEqual(10 * 45_000);
		// Where it doesn't say for how long, the five minutes its limit lasts.
		const silent = fakeCloudflare();
		silent.refuse(/^\/r2\/buckets$/u, 429, { times: 1 });
		const waited = { now: 0 };
		await run(begin(), silent, { clock: waited });
		expect(waited.now).toBeGreaterThanOrEqual(RATE_LIMIT_MS);
	});

	it("makes each queue and consumer once, though Cloudflare was busy making them", async () => {
		const cloudflare = fakeCloudflare();
		cloudflare.refuse(/^\/queues$/u, 503, { method: "POST", times: 1 });
		cloudflare.refuse(/^\/queues\/[^/]+\/consumers$/u, 503, { method: "POST", times: 1 });
		const state = begin();
		await run(state, cloudflare);
		expect(finished(installOf(state))).toBe(true);
		expect(cloudflare.made.queues.map((one) => one.queue_name)).toEqual([
			"acme-ingest",
			"acme-ingest-urgent",
			"acme-ingest-dlq",
			"acme-destinations",
			"acme-destinations-dlq",
		]);
		expect(cloudflare.made.consumers).toHaveLength(5);
	});

	it("tries again where the release's files didn't answer", async () => {
		const cloudflare = fakeCloudflare();
		let dropped = 0;
		const flaky = releaseAt("https://releases.example/test/", async (input) => {
			if (dropped++ < 2) throw new Error("Network connection lost.");
			return new Response(`content of ${urlOf(input)}`);
		});
		const state = begin();
		await run(state, cloudflare, {
			store: { release: () => store.release(), file: (key) => flaky.file(key) },
		});
		expect(finished(installOf(state))).toBe(true);
		expect(dropped).toBeGreaterThan(2);
	});

	it("uploads a Worker again where Cloudflare refused it for its startup's time", async () => {
		// Measured anew at each upload: the same bundle passes most times and fails some.
		const cloudflare = fakeCloudflare();
		cloudflare.refuse(/^\/workers\/scripts\/acme\b/u, 400, {
			method: "PUT",
			times: 2,
			code: 10021,
		});
		const state = begin();
		await run(state, cloudflare);
		expect(finished(installOf(state))).toBe(true);
		expect(
			cloudflare.calls.filter(
				(call) => call.method === "PUT" && call.path.startsWith("/workers/scripts/acme?"),
			).length,
		).toBeGreaterThanOrEqual(3);
	});

	it("stops with words to act on where Cloudflare refuses, and carries on once put right", async () => {
		const cloudflare = fakeCloudflare();
		cloudflare.refuse(/^\/d1\/database$/u, 403, { method: "POST", times: 1 });
		const state = begin();
		await run(state, cloudflare);
		expect(failure(installOf(state))).toMatchObject({
			id: "queue",
			error: expect.stringMatching(/refused.*role/u),
		});
		expect(carryOn(state, 0)).toBe(true);
		await run(state, cloudflare);
		expect(finished(installOf(state))).toBe(true);
	});

	it("counts how long it ran, leaving out the time it stood stopped", async () => {
		const cloudflare = fakeCloudflare();
		cloudflare.refuse(/^\/d1\/database$/u, 403, { method: "POST", times: 1 });
		const state = begin();
		const clock = { now: 0 };
		await run(state, cloudflare, { clock });
		const stopped = installOf(state);
		expect(stopped.runningSince).toBeUndefined();
		expect(stopped.ranMs).toBe(clock.now);
		// Carried on an hour later: the hour isn't counted.
		clock.now += 60 * 60_000;
		carryOn(state, clock.now);
		expect(installOf(state).runningSince).toBe(clock.now);
		const from = clock.now;
		await run(state, cloudflare, { clock });
		expect(finished(installOf(state))).toBe(true);
		expect(installOf(state).ranMs).toBe((stopped.ranMs ?? 0) + (clock.now - from));
		expect(installOf(state).runningSince).toBeUndefined();
	});

	it("says to turn R2 on where the account hasn't", async () => {
		const cloudflare = fakeCloudflare();
		cloudflare.refuse(/^\/r2\/buckets$/u, 403, { code: 10042 });
		const state = begin();
		await run(state, cloudflare);
		expect(failure(installOf(state))?.error).toMatch(/turn it on in the dashboard/u);
	});

	it("asks the person to sign in again where their token lapsed", async () => {
		const cloudflare = fakeCloudflare();
		cloudflare.refuse(/^\/pipelines\/v1\/streams$/u, 401, { times: 1 });
		const state = begin();
		await run(state, cloudflare);
		expect(waitingOnYou(installOf(state))).toMatchObject({
			id: "tables",
			error: expect.stringMatching(/sign in again/u),
		});
	});

	it("asks a Worker that doesn't answer yet again, and gives up after five minutes", async () => {
		const cloudflare = fakeCloudflare();
		cloudflare.setHealthy(false);
		const state = begin();
		const clock = { now: 0 };
		await run(state, cloudflare, { clock });
		expect(failure(installOf(state))).toMatchObject({
			id: "checks",
			error: "It doesn't answer yet, after five minutes",
		});
		cloudflare.setHealthy(true);
		carryOn(state, clock.now);
		await run(state, cloudflare, { clock });
		expect(finished(installOf(state))).toBe(true);
	});

	it("waits for streams Cloudflare can't bind to a Worker yet", async () => {
		const cloudflare = fakeCloudflare();
		const state = begin();
		let refused = 0;
		const fetcher = cloudflare.fetch;
		cloudflare.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = new URL(urlOf(input)).pathname.replace(`/client/v4/accounts/${ACCOUNT}`, "");
			if (path === "/workers/scripts/acme" && init?.method === "PUT" && refused++ < 2)
				return Response.json(
					{
						success: false,
						result: null,
						errors: [
							{
								code: 10021,
								message: "Pipeline binding error. Please try again later or contact support.",
							},
						],
					},
					{ status: 400 },
				);
			return fetcher(input, init);
		}) as typeof fetch;
		await run(state, cloudflare);
		expect(refused).toBeGreaterThan(2);
		expect(finished(installOf(state))).toBe(true);
	});

	it("goes on without the update token where Cloudflare won't make it, and says so", async () => {
		const cloudflare = fakeCloudflare();
		const tokens = /^\/tokens$/u;
		const state = begin();
		// The tables' and analytics' tokens made, the third refused.
		let made = 0;
		const fetcher = cloudflare.fetch;
		cloudflare.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = new URL(urlOf(input)).pathname.replace(`/client/v4/accounts/${ACCOUNT}`, "");
			if (tokens.test(path) && init?.method === "POST" && ++made === 3)
				return Response.json(
					{ success: false, result: null, errors: [{ code: 1001, message: "Invalid resource" }] },
					{ status: 400 },
				);
			return fetcher(input, init);
		}) as typeof fetch;
		await run(state, cloudflare);
		const install = installOf(state);
		expect(finished(install)).toBe(true);
		expect(install.steps.find((step) => step.id === "updates")?.detail).toMatch(
			/Not made: Invalid resource/u,
		);
	});

	it("gives the Worker its update token though Cloudflare was busy when it was first handed over", async () => {
		const cloudflare = fakeCloudflare();
		// The token is made, and setting it as the Worker's secret answers 503, twice.
		cloudflare.refuse(/^\/workers\/scripts\/acme\/secrets-bulk$/u, 503, {
			method: "PATCH",
			times: 2,
		});
		const state = begin();
		await run(state, cloudflare);
		const install = installOf(state);
		expect(finished(install)).toBe(true);
		expect(install.steps.find((step) => step.id === "updates")?.detail).not.toMatch(/Not made/u);
		// Bound, and by the one token: none made again for the tries.
		expect(cloudflare.made.secrets.get("acme")).toEqual(["UPDATE_TOKEN"]);
		expect(cloudflare.made.tokens.filter((one) => one.name === "acme-updates")).toHaveLength(1);
		expect(cloudflare.made.tokens.find((one) => one.name === "acme-updates")?.id).toBe(
			state.made.updateTokenId,
		);
		expect(state.made.updateBound).toBe(true);
	});

	it("lets the analytics token read the account's zones, for the AI bots report", async () => {
		const cloudflare = fakeCloudflare();
		const state = begin();
		await run(state, cloudflare);
		expect(finished(installOf(state))).toBe(true);
		const token = cloudflare.made.tokens.find((one) => one.name === "acme-analytics");
		const account = `com.cloudflare.api.account.${ACCOUNT}`;
		expect(token?.policies).toEqual([
			{ effect: "allow", resources: { [account]: "*" }, permission_groups: [{ id: "group3" }] },
			{
				effect: "allow",
				resources: { [account]: { "com.cloudflare.api.account.zone.*": "*" } },
				permission_groups: [{ id: "group4" }],
			},
		]);
	});

	it("makes the analytics token with the account's alone where Cloudflare refuses the zones', and says so", async () => {
		const cloudflare = fakeCloudflare();
		const state = begin();
		const fetcher = cloudflare.fetch;
		cloudflare.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const path = new URL(urlOf(input)).pathname.replace(`/client/v4/accounts/${ACCOUNT}`, "");
			const body = typeof init?.body === "string" ? init.body : "";
			if (path === "/tokens" && init?.method === "POST" && body.includes("account.zone.*"))
				return Response.json(
					{
						success: false,
						result: null,
						errors: [{ code: 1001, message: "Permission not granted to this client" }],
					},
					{ status: 403 },
				);
			return fetcher(input, init);
		}) as typeof fetch;
		await run(state, cloudflare);
		const install = installOf(state);
		expect(finished(install)).toBe(true);
		const token = cloudflare.made.tokens.find((one) => one.name === "acme-analytics");
		expect(token?.policies).toHaveLength(1);
		expect(install.steps.find((step) => step.id === "tokens")?.detail).toMatch(
			/Not made: its read of the account's zones, for the AI bots report \(.*Permission not granted/u,
		);
	});
});

describe("a release's placeholders", () => {
	it("are filled as JSON writes strings, and one left unfilled is refused", () => {
		expect(filled({ a: "say {{x}}", b: ["{{x}}"] }, { x: 'a "quoted" value' })).toEqual({
			a: 'say a "quoted" value',
			b: ['a "quoted" value'],
		});
		expect(() => filled({ a: "{{missing}}" }, {})).toThrow(/\{\{missing\}\}/u);
	});
});

describe("where releases are published", () => {
	const at = (latest: unknown) =>
		(async (input: RequestInfo | URL) =>
			urlOf(input) === "https://releases.example/latest.json"
				? Response.json(latest)
				: new Response(null, { status: 404 })) as typeof fetch;

	it("names the newest under its version", async () => {
		await expect(
			latestRelease("https://releases.example", at({ version: "0.4.1" })),
		).resolves.toEqual({ version: "0.4.1", url: "https://releases.example/0.4.1/" });
	});

	it("refuses a version that isn't one segment of a path", async () => {
		for (const version of ["../x", "a/b", "", 3])
			await expect(latestRelease("https://releases.example/", at({ version }))).rejects.toThrow(
				/names no version/u,
			);
	});

	it("takes only a version a Worker's tag says back unchanged, so no deployment reads as behind its own release", async () => {
		for (const version of ["0.4.1", "7eab4ee", "trial-b", "2026.11.12-rc.1"]) {
			expect(VERSION.test(version), version).toBe(true);
			expect(releaseOfTags([DEPLOYMENT_TAG, releaseTag(version)]), version).toBe(version);
		}
		// A capital or an underscore is lost in the tag: refused where a release is built, published or read.
		for (const version of ["V2", "rc_1", "Trial-B"]) {
			expect(VERSION.test(version), version).toBe(false);
			expect(releaseOfTags([releaseTag(version)]), version).not.toBe(version);
			await expect(latestRelease("https://releases.example/", at({ version }))).rejects.toThrow(
				/names no version/u,
			);
		}
	});
});

describe("starting an install", () => {
	// What the person granted beyond the sign-in itself stays behind.
	const GRANT = {
		token: "token",
		expiresAt: 3_600_000,
		refreshToken: "refresh",
		scopes: ["d1.write"],
	};
	/** Installs as their objects say where they stand, by id, and each person's list. */
	const installer = (
		started: unknown[],
		standing = new Map<string, Install | null>(),
		lists = new Map<string, ListedInstall[]>(),
		/** The stopped updates and removals that give way to a new run, by id, as they do. */
		gaveWay: string[] = [],
	): Installer => ({
		namespace: {
			idFromName: (name) => name,
			get: (id) => ({
				start: async (input) => {
					started.push(input);
				},
				update: async (input) => {
					started.push({ ...input, kind: "update" });
				},
				removeDeployment: async (input) => {
					started.push({ ...input, kind: "remove" });
				},
				progress: async () => standing.get(id as string) ?? null,
				carryOn: async () => true,
				revealAdminToken: async () => null,
				ownerLink: async () => null,
				remove: async () => true,
				// As its object does: an update or a removal that stopped is forgotten, and no other.
				giveWay: async () => {
					const held = standing.get(id as string);
					if (!held || !(held.update || held.removal) || !failure(held)) return false;
					standing.set(id as string, null);
					gaveWay.push(id as string);
					return true;
				},
			}),
		},
		lists: {
			idFromName: (name) => name,
			get: (id) => {
				const entries = () => lists.get(id as string) ?? [];
				return {
					entries: async () => entries(),
					claim: async (entry) => {
						const holder = entries().find((one) => one.name === entry.name);
						if (holder) return holder;
						lists.set(id as string, [...entries(), entry]);
						return null;
					},
					drop: async (gone) => {
						lists.set(
							id as string,
							entries().filter((one) => !gone.includes(one.id)),
						);
					},
				};
			},
		},
		release: "https://releases.example/",
	});
	const account = {
		id: ACCOUNT,
		name: "Acme",
		plan: "unknown" as const,
		canDeploy: true,
		deployments: [],
	};
	const withRelease = (cloudflare: ReturnType<typeof fakeCloudflare>) =>
		(async (input: RequestInfo | URL, init?: RequestInit) =>
			urlOf(input) === "https://releases.example/latest.json"
				? Response.json({ version: RELEASE.version })
				: urlOf(input).startsWith("https://releases.example/")
					? Response.json(RELEASE)
					: cloudflare.fetch(input, init)) as typeof fetch;

	it("checks the account first, then starts it in its own object", async () => {
		const cloudflare = fakeCloudflare();
		const started: unknown[] = [];
		const api = cloudflareApi(
			{ clientId: "c", clientSecret: "s", installer: installer(started) },
			withRelease(cloudflare),
		);
		const id = await api.install(GRANT, account, { name: "acme", location: "eu", by: "person-1" });
		expect(started).toEqual([
			{
				id,
				accountId: ACCOUNT,
				name: "acme",
				location: "eu",
				release: "https://releases.example/test/",
				by: "person-1",
				kept: { bucket: false, database: false },
				// Its scopes leave out making tokens, so the install will stop and ask for it.
				signIn: {
					token: "token",
					expiresAt: 3_600_000,
					refreshToken: "refresh",
					mayMakeTokens: false,
				},
			},
		]);
	});

	it("refuses an account with no workers.dev subdomain, or no room for the tables", async () => {
		const cloudflare = fakeCloudflare();
		const api = cloudflareApi(
			{ clientId: "c", clientSecret: "s", installer: installer([]) },
			withRelease(cloudflare),
		);
		cloudflare.setSubdomain(null);
		await expect(
			api.install(GRANT, account, { name: "acme", location: "eu", by: "person-1" }),
		).rejects.toThrow(/workers\.dev subdomain/u);
		cloudflare.setSubdomain("acme");
		for (let i = 0; i < 19; i++) cloudflare.made.streams.push({ id: `s${i}`, name: `s${i}` });
		await expect(
			api.install(GRANT, account, { name: "acme", location: "eu", by: "person-1" }),
		).rejects.toThrow(/no room/u);
	});

	it("says to turn R2 on where the account hasn't, before anything is made", async () => {
		const cloudflare = fakeCloudflare();
		// As R2 answers every call of an account without it: not entitled.
		cloudflare.refuse(/^\/r2\/buckets/u, 403, { code: 10042 });
		const started: unknown[] = [];
		const lists = new Map<string, ListedInstall[]>();
		const api = cloudflareApi(
			{ clientId: "c", clientSecret: "s", installer: installer(started, undefined, lists) },
			withRelease(cloudflare),
		);
		await expect(
			api.install(GRANT, account, { name: "acme", location: "eu", by: "person-1" }),
		).rejects.toMatchObject({
			code: "r2",
			message: expect.stringMatching(/turn it on in the dashboard \(R2\)/u),
		});
		expect(started).toEqual([]);
		expect(lists.get(ACCOUNT)).toEqual([]);
		expect(cloudflare.calls.filter((call) => call.method !== "GET")).toEqual([]);
	});

	it("lists the person's unfinished installs, letting go of those that ended", async () => {
		const cloudflare = fakeCloudflare();
		const standing = new Map<string, Install | null>();
		const lists = new Map<string, ListedInstall[]>();
		const clock = { now: 0 };
		const api = cloudflareApi(
			{ clientId: "c", clientSecret: "s", installer: installer([], standing, lists) },
			withRelease(cloudflare),
			() => clock.now,
		);
		const begun = async (name: string, by = "person-1") =>
			api.install(GRANT, account, { name, location: "eu", by });
		const steps = (state: "done" | "failed") =>
			installOf(begin()).steps.map((step) => ({ ...step, state }));
		const stopped = await begun("acme");
		const done = await begun("two");
		const forgotten = await begun("three");
		const theirs = await begun("four", "person-2");
		standing.set(stopped, { ...installOf(begin()), id: stopped, steps: steps("failed") });
		standing.set(done, { ...installOf(begin()), id: done, steps: steps("done") });
		standing.set(forgotten, null);
		standing.set(theirs, { ...installOf(begin()), id: theirs, steps: steps("failed") });
		// One listed a moment ago whose object says nothing yet is starting, and stays listed.
		expect((await api.unfinished("person-1", ACCOUNT)).map((one) => one.id)).toEqual([stopped]);
		expect(lists.get(ACCOUNT)?.map((one) => one.id)).toEqual([stopped, forgotten, theirs]);
		clock.now = 10 * 60_000;
		expect((await api.unfinished("person-1", ACCOUNT)).map((one) => one.id)).toEqual([stopped]);
		expect(lists.get(ACCOUNT)?.map((one) => one.id)).toEqual([stopped, theirs]);
	});

	it("lets no two unfinished installs here share a name, whoever began them", async () => {
		const cloudflare = fakeCloudflare();
		const standing = new Map<string, Install | null>();
		const clock = { now: 0 };
		const api = cloudflareApi(
			{ clientId: "c", clientSecret: "s", installer: installer([], standing) },
			withRelease(cloudflare),
			() => clock.now,
		);
		const first = await api.install(GRANT, account, { name: "acme", location: "eu", by: "p1" });
		// Listed, its object not started yet: begun at the same moment, a second doesn't run beside it.
		await expect(
			api.install(GRANT, account, { name: "acme", location: "eu", by: "p2" }),
		).rejects.toMatchObject({ code: "unfinished-other", message: "acme is being started" });
		standing.set(first, { ...installOf(begin()), id: first });
		await expect(
			api.install(GRANT, account, { name: "acme", location: "eu", by: "p1" }),
		).rejects.toMatchObject({ code: "unfinished" });
		await expect(
			api.install(GRANT, account, { name: "acme", location: "eu", by: "p2" }),
		).rejects.toMatchObject({ code: "unfinished-other" });
		// Once it's gone, the name is free again.
		standing.set(first, null);
		clock.now = 10 * 60_000;
		await expect(
			api.install(GRANT, account, { name: "acme", location: "eu", by: "p2" }),
		).resolves.toBeTruthy();
	});

	it("starts an update in its own object, where its data is kept as its Worker was told", async () => {
		const cloudflare = fakeCloudflare();
		await run(begin(), cloudflare);
		const started: unknown[] = [];
		const api = cloudflareApi(
			{ clientId: "c", clientSecret: "s", installer: installer(started) },
			withRelease(cloudflare),
		);
		const deployed = {
			...account,
			deployments: [{ name: "acme", url: "https://acme.acme.workers.dev" }],
		};
		const id = await api.update(GRANT, deployed, { name: "acme", by: "person-1" });
		expect(started).toEqual([
			expect.objectContaining({ id, kind: "update", name: "acme", location: "eu", by: "person-1" }),
		]);
		await expect(api.update(GRANT, account, { name: "acme", by: "person-1" })).rejects.toThrow(
			/no deployment named acme/u,
		);
	});

	it("lets no update start while an install or another update of that name is unfinished", async () => {
		const cloudflare = fakeCloudflare();
		await run(begin(), cloudflare);
		const standing = new Map<string, Install | null>();
		const api = cloudflareApi(
			{ clientId: "c", clientSecret: "s", installer: installer([], standing) },
			withRelease(cloudflare),
		);
		const deployed = {
			...account,
			deployments: [{ name: "acme", url: "https://acme.acme.workers.dev" }],
		};
		const first = await api.update(GRANT, deployed, { name: "acme", by: "p1" });
		standing.set(first, {
			...installOf(newInstall({ ...begin(), kind: "update", made: nothingMade(), now: 0 })),
			id: first,
		});
		await expect(api.update(GRANT, deployed, { name: "acme", by: "p2" })).rejects.toMatchObject({
			code: "unfinished-other",
			message: "acme is being updated",
		});
		await expect(
			api.install(GRANT, account, { name: "acme", location: "eu", by: "p1" }),
		).rejects.toMatchObject({ code: "unfinished" });
	});

	it("lets a new update or removal take the place of one that stopped, and an install of none", async () => {
		const cloudflare = fakeCloudflare();
		await run(begin(), cloudflare);
		const standing = new Map<string, Install | null>();
		const lists = new Map<string, ListedInstall[]>();
		const gaveWay: string[] = [];
		const api = cloudflareApi(
			{ clientId: "c", clientSecret: "s", installer: installer([], standing, lists, gaveWay) },
			withRelease(cloudflare),
		);
		const deployed = {
			...account,
			deployments: [{ name: "acme", url: "https://acme.acme.workers.dev" }],
		};
		const stoppedAs = (id: string, kind: "update" | "remove") => {
			const run = installOf(newInstall({ ...begin(), kind, made: nothingMade(), now: 0 }));
			const [first, ...rest] = run.steps;
			if (!first) throw new Error("a run has steps");
			const steps = [{ ...first, state: "failed" as const, error: "the release is bad" }, ...rest];
			standing.set(id, { ...run, id, steps });
		};
		// An update that stopped, as on a bad release: neither carried on nor in the way.
		const stuck = await api.update(GRANT, deployed, { name: "acme", by: "p1" });
		stoppedAs(stuck, "update");
		// An install doesn't take its place: it has the deployment's own names to find free.
		await expect(
			api.install(GRANT, account, { name: "acme", location: "eu", by: "p1" }),
		).rejects.toMatchObject({ code: "unfinished" });
		// A new update does, whoever begins it, and holds the name in its turn.
		const next = await api.update(GRANT, deployed, { name: "acme", by: "p2" });
		expect(gaveWay).toEqual([stuck]);
		expect(lists.get(ACCOUNT)?.map((one) => one.id)).toEqual([next]);
		// And a removal takes a stopped update's place, or a stopped removal's.
		stoppedAs(next, "update");
		const removing = await api.uninstall(GRANT, deployed, { name: "acme", data: false, by: "p1" });
		stoppedAs(removing, "remove");
		const again = await api.uninstall(GRANT, deployed, { name: "acme", data: true, by: "p1" });
		expect(gaveWay).toEqual([stuck, next, removing]);
		expect(lists.get(ACCOUNT)?.map((one) => one.id)).toEqual([again]);
		// One still running is waited for.
		standing.set(again, {
			...installOf(newInstall({ ...begin(), kind: "remove", made: nothingMade(), now: 0 })),
			id: again,
		});
		await expect(api.update(GRANT, deployed, { name: "acme", by: "p1" })).rejects.toMatchObject({
			code: "unfinished",
			message: "acme is being removed",
		});
	});

	it("reserves the evaluations queue only for releases that use it", async () => {
		const cf = fakeCloudflare();
		cf.made.queues.push({ queue_id: "existing", queue_name: "acme-evaluations" });
		const api = rest("t", ACCOUNT, cf.fetch);
		await expect(preflight(api, "acme", RELEASE)).resolves.toMatchObject({ bucket: false });
		const release = structuredClone(RELEASE);
		(release.edge.metadata.bindings as Binding[]).push({
			type: "queue",
			name: "EVALUATIONS_QUEUE",
			queue_name: "{{name}}-evaluations",
		});
		await expect(preflight(api, "acme", release)).rejects.toMatchObject({ taken: ["queue"] });
	});

	it("takes over nothing of another's: every name it would give must be free", async () => {
		const taken = async (setUp: (cloudflare: ReturnType<typeof fakeCloudflare>) => void) => {
			const cloudflare = fakeCloudflare();
			setUp(cloudflare);
			try {
				await preflight(rest("t", ACCOUNT, cloudflare.fetch), "acme", RELEASE);
				return [];
			} catch (error) {
				return (error as { taken?: string[] }).taken;
			}
		};
		expect(await taken(() => {})).toEqual([]);
		// A deployment the site didn't install, untagged: its Worker.
		expect(await taken((cf) => cf.made.scripts.set("acme-auth", []))).toEqual(["worker"]);
		// A Worker of the name its capture Worker would take, should capture be served from a domain.
		expect(await taken((cf) => cf.made.scripts.set("acme-capture", []))).toEqual(["worker"]);
		// Streams another deployment named as this one would.
		expect(
			await taken((cf) => cf.made.sinks.push({ id: "x", name: EVENTS.sink, config: {} })),
		).toEqual(["pipelines"]);
		expect(
			await taken((cf) => cf.made.queues.push({ queue_id: "q", queue_name: "acme-destinations" })),
		).toEqual(["queue"]);
		for (const queue of ["acme-ingest", "acme-ingest-dlq", "acme-destinations-dlq"])
			expect(
				await taken((cf) => cf.made.queues.push({ queue_id: "q", queue_name: queue })),
			).toEqual(["queue"]);
		// A bucket that isn't kept data, and a database that isn't auth's.
		expect(await taken((cf) => cf.made.buckets.add("acme-events"))).toEqual(["bucket"]);
		expect(await taken((cf) => cf.made.databases.push({ uuid: "d", name: "acme-auth" }))).toEqual([
			"database",
		]);
	});

	it("knows kept data by its tags: this deployment's carried on, another's left", async () => {
		const kept = async (deployment: string) => {
			const cloudflare = fakeCloudflare();
			cloudflare.made.buckets.add("acme-events");
			cloudflare.made.catalogs.add("acme-events");
			cloudflare.made.tags.set("r2_bucket:acme-events", { "plovent-deployment": deployment });
			try {
				return await preflight(rest("t", ACCOUNT, cloudflare.fetch), "acme", RELEASE);
			} catch (error) {
				return (error as { taken?: string[] }).taken;
			}
		};
		expect(await kept("acme")).toEqual({ bucket: true, database: false });
		expect(await kept("other")).toEqual(["bucket"]);
	});

	it("reads a bucket's tags from before it was made again as none", async () => {
		const cloudflare = fakeCloudflare();
		cloudflare.made.buckets.add("acme-events");
		cloudflare.made.catalogs.add("acme-events");
		// Another deployment's bucket of this name, deleted: its tags stayed with the name.
		cloudflare.made.tags.set("r2_bucket:acme-events", { "plovent-deployment": "other" });
		cloudflare.made.tagged.set("r2_bucket:acme-events", "2025-06-01T00:00:00Z");
		expect(await preflight(rest("t", ACCOUNT, cloudflare.fetch), "acme", RELEASE)).toEqual({
			bucket: true,
			database: false,
		});
	});

	it("clears a kept database's signing keys, sealed under a secret that went with its Worker, and says the token is new", async () => {
		const cleared = (cloudflare: ReturnType<typeof fakeCloudflare>) =>
			cloudflare.calls.filter(
				(call) => (call.body as { sql?: string } | undefined)?.sql === 'DELETE FROM "jwks"',
			).length;
		// Over data kept from a deployment of its name: its database's keys go, once, before its Workers are there.
		const cloudflare = fakeCloudflare();
		cloudflare.made.buckets.add("acme-events");
		cloudflare.made.catalogs.add("acme-events");
		cloudflare.made.databases.push({ uuid: "d", name: "acme-auth" });
		cloudflare.made.migrations.push(RELEASE.migrations[0]?.name ?? "");
		const kept = await preflight(rest("t", ACCOUNT, cloudflare.fetch), "acme", RELEASE);
		const state = newInstall({ ...begin(), made: { ...nothingMade(), kept }, now: 0 });
		// Stopped once at its queues, after the keys went: tried again, they aren't cleared twice.
		cloudflare.refuse(/^\/tags$/u, 429, { times: 1, retryAfter: 1 });
		await run(state, cloudflare);
		expect(finished(installOf(state))).toBe(true);
		expect(cleared(cloudflare)).toBe(1);
		const at = (path: RegExp, which: (call: Call) => boolean) =>
			cloudflare.calls.findIndex((call) => path.test(call.path) && which(call));
		expect(at(/\/query$/u, (call) => /jwks/u.test(JSON.stringify(call.body)))).toBeLessThan(
			at(/^\/workers\/scripts\/acme-auth/u, (call) => call.method === "PUT"),
		);
		expect(installOf(state).keptData).toBe(true);
		// A fresh install has none to clear, and an update's database is its deployment's own.
		const fresh = fakeCloudflare();
		const first = begin();
		await run(first, fresh);
		expect(cleared(fresh)).toBe(0);
		expect(installOf(first).keptData).toBeUndefined();
		const update = newInstall({ ...begin(), kind: "update", made: nothingMade(), now: 0 });
		await run(update, fresh);
		expect(finished(installOf(update))).toBe(true);
		expect(cleared(fresh)).toBe(0);
		expect(installOf(update).keptData).toBeUndefined();
	});

	it("carries on kept data: a bucket with its catalog on, and auth's database", async () => {
		const cloudflare = fakeCloudflare();
		cloudflare.made.buckets.add("acme-events");
		cloudflare.made.catalogs.add("acme-events");
		cloudflare.made.databases.push({ uuid: "d", name: "acme-auth" });
		cloudflare.made.migrations.push(RELEASE.migrations[0]?.name ?? "");
		expect(await preflight(rest("t", ACCOUNT, cloudflare.fetch), "acme", RELEASE)).toEqual({
			bucket: true,
			database: true,
		});
	});

	it("says it isn't set up where the site has no installer", async () => {
		const api = cloudflareApi({ clientId: "c", clientSecret: "s" });
		await expect(
			api.install(GRANT, account, { name: "acme", location: "eu", by: "person-1" }),
		).rejects.toThrow(/isn't set up yet/u);
	});
});

describe("holding the person's sign-in", () => {
	const CLIENT = { clientId: "cid", clientSecret: "sec" };
	const HOUR = 3_600_000;
	/** The token endpoint, answering each request with the next of `answers`. */
	const endpoint = (...answers: Response[]) => {
		const asked: { url: string; body: URLSearchParams; auth: string | null }[] = [];
		const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
			asked.push({
				url: urlOf(input),
				body: new URLSearchParams(init?.body as URLSearchParams),
				auth: new Headers(init?.headers).get("authorization"),
			});
			return answers.shift() ?? new Response(null, { status: 500 });
		}) as typeof fetch;
		return { asked, fetcher };
	};
	const sign = held({ token: "t1", expiresAt: HOUR, refreshToken: "r1" }, true, 0);

	it("holds a renewable sign-in a day, and one that isn't only as long as its token", () => {
		expect(sign.until).toBe(HOLD_MS);
		expect(held({ token: "t", expiresAt: HOUR }, false, 0).until).toBe(HOUR);
	});

	it("renews near the hour's end, the refresh token that came back replacing the spent one", async () => {
		const { asked, fetcher } = endpoint(
			Response.json({ access_token: "t2", expires_in: 3600, refresh_token: "r2" }),
		);
		expect(await ready(sign, CLIENT, fetcher, HOUR - 10 * 60_000)).toBe(sign);
		expect(asked).toEqual([]);
		const now = HOUR - 60_000;
		expect(await ready(sign, CLIENT, fetcher, now)).toEqual({
			...sign,
			token: "t2",
			expiresAt: now + HOUR,
			refreshToken: "r2",
		});
		expect(asked[0]?.url).toBe("https://dash.cloudflare.com/oauth2/token");
		expect(asked[0]?.auth).toBe(`Basic ${btoa("cid:sec")}`);
		expect(Object.fromEntries(asked[0]?.body ?? [])).toEqual({
			grant_type: "refresh_token",
			refresh_token: "r1",
		});
	});

	it("lapses where Cloudflare refuses the refresh token or the day is up, and tries again where it's busy", async () => {
		const refused = endpoint(Response.json({ error: "invalid_grant" }, { status: 400 }));
		expect(await ready(sign, CLIENT, refused.fetcher, HOUR - 60_000)).toBeNull();
		const busy = endpoint(new Response(null, { status: 503 }));
		await expect(ready(sign, CLIENT, busy.fetcher, HOUR - 60_000)).rejects.toBeInstanceOf(
			TokenError,
		);
		// Rate limited, or timed out: neither says the refresh token is spent, which a request
		// Cloudflare never took can't have, so the sign-in is kept and asked for again.
		for (const answer of [
			new Response(null, { status: 429, headers: { "retry-after": "30" } }),
			new Response(null, { status: 408 }),
			new Response(null, { status: 425 }),
		]) {
			const error = await ready(sign, CLIENT, endpoint(answer).fetcher, HOUR - 60_000).catch(
				(caught: unknown) => caught,
			);
			expect(error, String(answer.status)).toBeInstanceOf(TokenError);
			expect((error as TokenError).lapsed, String(answer.status)).toBe(false);
		}
		// Any other refusal, 401's among them, is one asking again won't change: lapsed.
		for (const status of [401, 403])
			expect(
				await ready(sign, CLIENT, endpoint(new Response(null, { status })).fetcher, HOUR - 60_000),
				String(status),
			).toBeNull();
		expect(await ready(sign, CLIENT, endpoint().fetcher, HOLD_MS)).toBeNull();
		// Without a refresh token, or a client to renew with, the hour is all there is.
		expect(await ready(sign, undefined, endpoint().fetcher, HOUR + 1)).toBeNull();
	});

	it("revokes the refresh token, which takes its tokens with it", async () => {
		const { asked, fetcher } = endpoint(new Response(null, { status: 200 }));
		expect(await revoke(CLIENT, "r1", fetcher)).toBe(true);
		expect(asked[0]?.url).toBe("https://dash.cloudflare.com/oauth2/revoke");
		expect(Object.fromEntries(asked[0]?.body ?? [])).toEqual({
			token: "r1",
			token_type_hint: "refresh_token",
		});
	});
});

describe("an install's own object", () => {
	const HOUR = 3_600_000;
	const DAY = 24 * HOUR;

	/** The object with storage in memory, its alarm noted, and Cloudflare, the release and OAuth stood in. */
	function object(cloudflare: ReturnType<typeof fakeCloudflare>) {
		const storage = new Map<string, unknown>();
		const alarm = { at: null as number | null };
		const ctx = {
			storage: {
				get: async (key: string) => structuredClone(storage.get(key)),
				put: async (entries: Record<string, unknown>) => {
					for (const [key, value] of Object.entries(entries))
						storage.set(key, structuredClone(value));
				},
				delete: async (keys: string[]) => keys.filter((key) => storage.delete(key)).length,
				deleteAll: async () => storage.clear(),
				setAlarm: async (at: number) => {
					alarm.at = at;
				},
				getAlarm: async () => alarm.at,
			},
			blockConcurrencyWhile: async <T>(callback: () => Promise<T>) => callback(),
		};
		const installs = new Installs(ctx as never, {
			SESSION_SECRET: "secret",
			CF_OAUTH_CLIENT_ID: "cid",
			CF_OAUTH_CLIENT_SECRET: "sec",
		});
		const revoked: string[] = [];
		/** Revocations Cloudflare is yet too busy for. */
		const busy = { revoking: 0 };
		vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = urlOf(input);
			if (url.endsWith("/release.json")) return Response.json(RELEASE);
			if (url.startsWith("https://releases.example/")) return new Response(`content of ${url}`);
			if (url === "https://dash.cloudflare.com/oauth2/revoke") {
				if (busy.revoking > 0) {
					busy.revoking -= 1;
					return new Response(null, { status: 503 });
				}
				revoked.push(new URLSearchParams(init?.body as URLSearchParams).get("token") ?? "");
				return new Response(null);
			}
			return cloudflare.fetch(input, init);
		});
		/** Its alarms, the clock jumping to each, until the next is past `until`. */
		const drive = async (until: number) => {
			while (alarm.at !== null && alarm.at <= until) {
				vi.setSystemTime(Math.max(Date.now(), alarm.at));
				alarm.at = null;
				await installs.alarm();
			}
		};
		return { installs, storage, alarm, revoked, busy, drive };
	}

	const start = (
		installs: Installs,
		kept = { bucket: false, database: false },
		mayMakeTokens = false,
	) =>
		installs.start({
			id: "install-1",
			accountId: ACCOUNT,
			name: "acme",
			location: "eu",
			release: "https://releases.example/test/",
			by: "person-1",
			kept,
			signIn: { token: "t1", expiresAt: HOUR, refreshToken: "r1", mayMakeTokens },
		});

	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"], now: 0 });
	});
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
	});

	it("keeps none of what Cloudflare showed once when done, but the admin token, shown once", async () => {
		const { installs, storage, alarm, revoked, drive } = object(fakeCloudflare());
		await start(installs);
		await drive(10 * 60_000);
		expect(waitingOnYou((await installs.progress(ACCOUNT, "person-1")) as Install)?.id).toBe(
			"tokens",
		);
		// Stopped at the tokens, the sign-in it held went at once.
		expect(revoked).toEqual(["r1"]);
		expect(storage.has("grant")).toBe(false);
		await installs.carryOn(ACCOUNT, "person-1", {
			token: "t2",
			expiresAt: Date.now() + HOUR,
			refreshToken: "r2",
			mayMakeTokens: true,
		});
		expect(revoked).toEqual(["r1"]);
		await drive(Date.now() + 10 * 60_000);
		const done = (await installs.progress(ACCOUNT, "person-1")) as Install;
		expect(finished(done)).toBe(true);
		expect(revoked).toEqual(["r1", "r2"]);
		// And, no value of Cloudflare's, until when it stays its beginner's to watch.
		expect([...storage.keys()].sort()).toEqual(["admin", "by", "state", "yoursUntil"]);
		expect(done.adminTokenHeld).toBe(true);
		expect(await installs.revealAdminToken("elsewhere", "person-1")).toBeNull();
		// Only to the person who began it: not to someone else in the account.
		expect(await installs.progress(ACCOUNT, "person-2")).toBeNull();
		expect(await installs.revealAdminToken(ACCOUNT, "person-2")).toBeNull();
		expect(await installs.revealAdminToken(ACCOUNT, "person-1")).toMatch(/^[0-9a-f]{64}$/u);
		expect(await installs.revealAdminToken(ACCOUNT, "person-1")).toBeNull();
		expect((await installs.progress(ACCOUNT, "person-1"))?.adminTokenHeld).toBe(false);
		expect(alarm.at).toBe(Date.now() + DAY);
	});

	it("says to the person who began it, and no one else, how long it stays theirs to watch: as long as its sign-in could be held", async () => {
		const { installs, storage, drive } = object(fakeCloudflare());
		await start(installs, { bucket: false, database: false }, true);
		// Running: a day from when Cloudflare gave it its sign-in.
		expect((await installs.progress(ACCOUNT, "person-1"))?.yoursUntil).toBe(HOLD_MS);
		expect(await installs.progress(ACCOUNT, "someone-else")).toBeNull();
		await drive(10 * 60_000);
		// Done, its sign-in let go of: theirs still, to see its admin token once.
		const done = (await installs.progress(ACCOUNT, "person-1")) as Install;
		expect(finished(done)).toBe(true);
		expect(storage.has("grant")).toBe(false);
		expect(done.adminTokenHeld).toBe(true);
		expect(done.yoursUntil).toBe(HOLD_MS);
		// Past it, nothing is said: the person signs in again to see it.
		vi.setSystemTime(HOLD_MS + 1);
		expect((await installs.progress(ACCOUNT, "person-1"))?.yoursUntil).toBeUndefined();
	});

	it("makes the tokens without stopping where Install's consent let it", async () => {
		const { installs, revoked, drive } = object(fakeCloudflare());
		await start(installs, undefined, true);
		await drive(10 * 60_000);
		const done = (await installs.progress(ACCOUNT, "person-1")) as Install;
		expect(waitingOnYou(done)).toBeUndefined();
		expect(finished(done)).toBe(true);
		expect(revoked).toEqual(["r1"]);
	});

	it("forgets an unshown admin token after a day", async () => {
		const { installs, storage, drive } = object(fakeCloudflare());
		await start(installs);
		await drive(10 * 60_000);
		await installs.carryOn(ACCOUNT, "person-1", {
			token: "t2",
			expiresAt: Date.now() + HOUR,
			refreshToken: "r2",
			mayMakeTokens: true,
		});
		await drive(Date.now() + 10 * 60_000);
		expect(storage.has("admin")).toBe(true);
		await drive(Date.now() + DAY);
		expect([...storage.keys()].sort()).toEqual(["by", "state", "yoursUntil"]);
	});

	it("tries a failed install again with a fresh sign-in, from the step that stopped", async () => {
		const cloudflare = fakeCloudflare();
		cloudflare.refuse(/^\/r2\/buckets$/u, 403, { times: 1 });
		const { installs, revoked, drive } = object(cloudflare);
		await start(installs);
		await drive(10 * 60_000);
		expect(failure((await installs.progress(ACCOUNT, "person-1")) as Install)?.id).toBe("bucket");
		await installs.carryOn(ACCOUNT, "person-1", {
			token: "t2",
			expiresAt: Date.now() + HOUR,
			refreshToken: "r2",
			mayMakeTokens: true,
		});
		await drive(Date.now() + 10 * 60_000);
		expect(finished((await installs.progress(ACCOUNT, "person-1")) as Install)).toBe(true);
		expect(cloudflare.made.buckets.size).toBe(1);
		expect(revoked).toEqual(["r1", "r2"]);
	});

	it("removes what a stopped install made, for the person who began it, then itself", async () => {
		const cloudflare = fakeCloudflare();
		const { installs, storage, revoked, drive } = object(cloudflare);
		await start(installs);
		await drive(10 * 60_000);
		expect(waitingOnYou((await installs.progress(ACCOUNT, "person-1")) as Install)?.id).toBe(
			"tokens",
		);
		const signIn = {
			token: "t2",
			expiresAt: Date.now() + HOUR,
			refreshToken: "r2",
			mayMakeTokens: true,
		};
		expect(await installs.remove(ACCOUNT, "person-2", signIn)).toBe(false);
		expect(await installs.remove(ACCOUNT, "person-1", signIn)).toBe(true);
		expect((await installs.progress(ACCOUNT, "person-1"))?.removing).toBe(true);
		await drive(Date.now() + 10 * 60_000);
		expect(storage.size).toBe(0);
		expect(revoked).toEqual(["r1", "r2"]);
		expect([...cloudflare.made.buckets]).toEqual([]);
		expect(cloudflare.made.queues).toEqual([]);
		expect(cloudflare.made.databases).toEqual([]);
	});

	it("leaves data that was there before it, removing what it made", async () => {
		const cloudflare = fakeCloudflare();
		// Kept from a deployment of the same name, uninstalled with its data.
		cloudflare.made.buckets.add("acme-events");
		cloudflare.made.catalogs.add("acme-events");
		const { installs, storage, drive } = object(cloudflare);
		await start(installs, { bucket: true, database: false });
		await drive(10 * 60_000);
		await installs.remove(ACCOUNT, "person-1", {
			token: "t2",
			expiresAt: Date.now() + HOUR,
			refreshToken: "r2",
			mayMakeTokens: true,
		});
		await drive(Date.now() + 10 * 60_000);
		expect(storage.size).toBe(0);
		expect([...cloudflare.made.buckets]).toEqual(["acme-events"]);
		expect([...cloudflare.made.catalogs]).toEqual(["acme-events"]);
		expect(cloudflare.made.queues).toEqual([]);
		expect(cloudflare.made.databases).toEqual([]);
	});

	it("leaves a piece it tagged that says it's another's now", async () => {
		const cloudflare = fakeCloudflare();
		const { installs, storage, drive } = object(cloudflare);
		await start(installs);
		await drive(10 * 60_000);
		// Its bucket, since deleted and made again by someone else, who tagged it theirs.
		cloudflare.made.tags.set("r2_bucket:acme-events", { "plovent-install": "someone-else" });
		await installs.remove(ACCOUNT, "person-1", {
			token: "t2",
			expiresAt: Date.now() + HOUR,
			refreshToken: "r2",
			mayMakeTokens: true,
		});
		await drive(Date.now() + 10 * 60_000);
		expect(storage.size).toBe(0);
		expect([...cloudflare.made.buckets]).toEqual(["acme-events"]);
		expect(cloudflare.made.queues).toEqual([]);
	});

	it("leaves its queues together where one it tagged says it's another's now", async () => {
		const cloudflare = fakeCloudflare();
		const { installs, storage, drive } = object(cloudflare);
		await start(installs);
		await drive(10 * 60_000);
		const ingest = cloudflare.made.queues.find((one) => one.queue_name === "acme-ingest");
		cloudflare.made.tags.set(`queue:${ingest?.queue_id}`, { "plovent-install": "someone-else" });
		await installs.remove(ACCOUNT, "person-1", {
			token: "t2",
			expiresAt: Date.now() + HOUR,
			refreshToken: "r2",
			mayMakeTokens: true,
		});
		await drive(Date.now() + 10 * 60_000);
		expect(storage.size).toBe(0);
		expect(cloudflare.made.queues.map((one) => one.queue_name)).toEqual([
			"acme-ingest",
			"acme-ingest-urgent",
			"acme-ingest-dlq",
			"acme-destinations",
			"acme-destinations-dlq",
		]);
		expect([...cloudflare.made.buckets]).toEqual([]);
	});

	it("clears the tags of what it removes, keeping what it found its own past a refusal", async () => {
		const cloudflare = fakeCloudflare();
		const { installs, storage, drive } = object(cloudflare);
		await start(installs);
		await drive(10 * 60_000);
		const [queue] = cloudflare.made.queues;
		expect(cloudflare.made.tags.get(`queue:${queue?.queue_id}`)).toHaveProperty("plovent-install");
		// Its tags cleared, then Cloudflare busy deleting it: tried again, still its own.
		cloudflare.refuse(/^\/queues\/[^/]+$/u, 503, { method: "DELETE", times: 1 });
		await installs.remove(ACCOUNT, "person-1", {
			token: "t2",
			expiresAt: Date.now() + HOUR,
			refreshToken: "r2",
			mayMakeTokens: true,
		});
		await drive(Date.now() + 10 * 60_000);
		expect(storage.size).toBe(0);
		expect(cloudflare.made.queues).toEqual([]);
		expect([...cloudflare.made.buckets]).toEqual([]);
		for (const [key, tags] of cloudflare.made.tags) expect([key, tags]).toEqual([key, {}]);
	});

	it("removes only what it got to: another's things of its names it never reached stay", async () => {
		const cloudflare = fakeCloudflare();
		const { installs, storage, drive } = object(cloudflare);
		await start(installs);
		await drive(10 * 60_000);
		// Made after it stopped, before its tables, Workers and tokens: not its own.
		cloudflare.made.scripts.set("acme", []);
		cloudflare.made.streams.push({ id: "s", name: EVENTS.stream });
		cloudflare.made.tokens.push({ id: "t", name: "acme-tables", policies: [] });
		await installs.remove(ACCOUNT, "person-1", {
			token: "t2",
			expiresAt: Date.now() + HOUR,
			refreshToken: "r2",
			mayMakeTokens: true,
		});
		await drive(Date.now() + 10 * 60_000);
		expect(storage.size).toBe(0);
		expect([...cloudflare.made.scripts.keys()]).toEqual(["acme"]);
		expect(cloudflare.made.streams.map((one) => one.id)).toEqual(["s"]);
		expect(cloudflare.made.tokens.map((one) => one.id)).toEqual(["t"]);
		expect(cloudflare.made.buckets.size).toBe(0);
	});

	it("removes what a stopped install made though its bucket takes many turns and the rate limit is met, where R2's S3 API won't take its objects a thousand a call", async () => {
		const cloudflare = fakeCloudflare();
		cloudflare.s3Deletes("refused");
		const { installs, storage, drive } = object(cloudflare);
		await start(installs);
		await drive(10 * 60_000);
		cloudflare.made.objects.set(
			"acme-events",
			Array.from({ length: 1200 }, (_, at) => `ingest/spill/${at}`),
		);
		// More refusals than removing has tries: waited out, they aren't tries.
		cloudflare.refuse(/^\/r2\/buckets\/acme-events\/objects\//u, 429, {
			method: "DELETE",
			times: 7,
			retryAfter: 60,
		});
		await installs.remove(ACCOUNT, "person-1", {
			token: "t2",
			expiresAt: Date.now() + 24 * HOUR,
			refreshToken: "r2",
			mayMakeTokens: true,
		});
		await drive(Date.now() + HOUR);
		expect(storage.size).toBe(0);
		expect(cloudflare.made.objects.get("acme-events")).toEqual([]);
		expect([...cloudflare.made.buckets]).toEqual([]);
	});

	it("says why removing stopped, and can carry on installing after all", async () => {
		const cloudflare = fakeCloudflare();
		const { installs, storage, revoked, drive } = object(cloudflare);
		await start(installs);
		await drive(10 * 60_000);
		cloudflare.refuse(/^\/queues\/[^/]+$/u, 403);
		await installs.remove(ACCOUNT, "person-1", {
			token: "t2",
			expiresAt: Date.now() + HOUR,
			refreshToken: "r2",
			mayMakeTokens: true,
		});
		await drive(Date.now() + 10 * 60_000);
		const stopped = (await installs.progress(ACCOUNT, "person-1")) as Install;
		expect(stopped.removing).toBeUndefined();
		expect(stopped.removeError).toBeTruthy();
		expect(storage.has("grant")).toBe(false);
		expect(revoked).toEqual(["r1", "r2"]);
		expect(
			await installs.carryOn(ACCOUNT, "person-1", {
				token: "t3",
				expiresAt: Date.now() + HOUR,
				refreshToken: "r3",
				mayMakeTokens: true,
			}),
		).toBe(true);
		expect((await installs.progress(ACCOUNT, "person-1"))?.removeError).toBeUndefined();
	});

	it("carries on installing after a removal that took part of what it made: begun again, what is gone made anew", async () => {
		const cloudflare = fakeCloudflare();
		const { installs, drive } = object(cloudflare);
		// Stopped at the Workers, its bucket, queues, tokens and tables made.
		cloudflare.refuse(/^\/workers\/scripts\/acme$/u, 403, { method: "PUT", times: 1 });
		await start(installs, { bucket: false, database: false }, true);
		await drive(10 * 60_000);
		expect(failure((await installs.progress(ACCOUNT, "person-1")) as Install)?.id).toBe("workers");
		const before = {
			queues: cloudflare.made.queues.map((one) => one.queue_id),
			tokens: cloudflare.made.tokens.map((one) => one.id),
		};
		expect(before.queues).toHaveLength(5);
		// Removing takes its queues, streams and tokens, and stops at the database.
		cloudflare.refuse(/^\/d1\/database\/[^/]+$/u, 403, { method: "DELETE", times: 1 });
		await installs.remove(ACCOUNT, "person-1", {
			token: "t2",
			expiresAt: Date.now() + HOUR,
			refreshToken: "r2",
			mayMakeTokens: true,
		});
		await drive(Date.now() + 10 * 60_000);
		expect((await installs.progress(ACCOUNT, "person-1"))?.removeError).toBeTruthy();
		expect(cloudflare.made.queues).toEqual([]);
		expect(cloudflare.made.streams).toEqual([]);
		expect(cloudflare.made.tokens).toEqual([]);
		expect([...cloudflare.made.buckets]).toEqual(["acme-events"]);
		// Carrying on after all: every step again, finding the bucket and database still there.
		expect(
			await installs.carryOn(ACCOUNT, "person-1", {
				token: "t3",
				expiresAt: Date.now() + HOUR,
				refreshToken: "r3",
				mayMakeTokens: true,
			}),
		).toBe(true);
		await drive(Date.now() + 10 * 60_000);
		const done = (await installs.progress(ACCOUNT, "person-1")) as Install;
		expect(failure(done)).toBeUndefined();
		expect(finished(done)).toBe(true);
		// New queues and tokens, none of the ids it had noted; one bucket, one database.
		expect(cloudflare.made.queues).toHaveLength(5);
		expect(cloudflare.made.queues.some((one) => before.queues.includes(one.queue_id))).toBe(false);
		expect(cloudflare.made.consumers.length).toBeGreaterThan(0);
		expect(
			cloudflare.made.consumers.every((one) =>
				cloudflare.made.queues.some((queue) => queue.queue_id === one.queue_id),
			),
		).toBe(true);
		expect(cloudflare.made.tokens.some((one) => before.tokens.includes(one.id))).toBe(false);
		expect(cloudflare.made.tokens.map((one) => one.name).sort()).toEqual(
			expect.arrayContaining(["acme-analytics", "acme-tables"]),
		);
		expect([...cloudflare.made.buckets]).toEqual(["acme-events"]);
		expect(cloudflare.made.databases).toHaveLength(1);
		expect([...cloudflare.made.scripts.keys()].sort()).toEqual(["acme", "acme-auth"]);
		expect(done.adminTokenHeld).toBe(true);
	});

	it("lets go of a stopped install's sign-in at once, and of the install a week on", async () => {
		const cloudflare = fakeCloudflare();
		cloudflare.refuse(/^\/r2\/buckets$/u, 403);
		const { installs, storage, revoked, drive } = object(cloudflare);
		await start(installs);
		await drive(10 * 60_000);
		expect(failure((await installs.progress(ACCOUNT, "person-1")) as Install)?.id).toBe("bucket");
		expect(storage.has("grant")).toBe(false);
		expect(revoked).toEqual(["r1"]);
		await drive(DAY);
		expect(storage.has("state")).toBe(true);
		await drive(8 * DAY);
		expect(storage.size).toBe(0);
	});

	it("takes no new sign-in while it runs or once it's done: the one it runs with stays", async () => {
		const { installs, storage, revoked, drive } = object(fakeCloudflare());
		await start(installs, undefined, true);
		const offered = {
			token: "t2",
			expiresAt: Date.now() + HOUR,
			refreshToken: "r2",
			mayMakeTokens: true,
		};
		const running = storage.get("grant");
		// Running: its sign-in isn't revoked from under it, nor another put in its place.
		expect(await installs.carryOn(ACCOUNT, "person-1", offered)).toBe(false);
		expect(revoked).toEqual([]);
		expect(storage.get("grant")).toBe(running);
		await drive(10 * 60_000);
		expect(finished((await installs.progress(ACCOUNT, "person-1")) as Install)).toBe(true);
		expect(revoked).toEqual(["r1"]);
		// Done: it has let go of its own, and takes none to hold.
		expect(await installs.carryOn(ACCOUNT, "person-1", offered)).toBe(false);
		expect(storage.has("grant")).toBe(false);
		expect(revoked).toEqual(["r1"]);
	});

	it("tries again to revoke a sign-in Cloudflare was too busy to, the install and its admin token kept as they were", async () => {
		const { installs, storage, alarm, revoked, busy, drive } = object(fakeCloudflare());
		await start(installs);
		busy.revoking = 2;
		await drive(10 * 60_000);
		// Stopped at its tokens: let go of twice in vain, then revoked, and nothing of it kept.
		expect(revoked).toEqual(["r1"]);
		expect(storage.has("owed")).toBe(false);
		expect(storage.has("grant")).toBe(false);
		expect(waitingOnYou((await installs.progress(ACCOUNT, "person-1")) as Install)?.id).toBe(
			"tokens",
		);
		// Its alarm is back on the week it is kept for.
		expect(alarm.at).toBe(storage.get("forget"));
		await installs.carryOn(ACCOUNT, "person-1", {
			token: "t2",
			expiresAt: Date.now() + HOUR,
			refreshToken: "r2",
			mayMakeTokens: true,
		});
		busy.revoking = 1;
		await drive(Date.now() + 10 * 60_000);
		const done = (await installs.progress(ACCOUNT, "person-1")) as Install;
		expect(finished(done)).toBe(true);
		expect(revoked).toEqual(["r1", "r2"]);
		expect(storage.has("owed")).toBe(false);
		// Woken early to revoke it again, the admin token still waits out its day.
		expect(done.adminTokenHeld).toBe(true);
		await drive(Date.now() + DAY);
		expect([...storage.keys()].sort()).toEqual(["by", "state", "yoursUntil"]);
	});

	it("gives way to a new run where it's an update or a removal that stopped, and only then", async () => {
		const update = object(fakeCloudflare());
		await update.installs.update({
			id: "update-1",
			accountId: ACCOUNT,
			name: "acme",
			location: "eu",
			release: "https://releases.example/test/",
			by: "person-1",
			signIn: { token: "t1", expiresAt: HOUR, refreshToken: "r1", mayMakeTokens: true },
		});
		// Running, it is waited for.
		expect(await update.installs.giveWay(ACCOUNT)).toBe(false);
		await update.drive(10 * 60_000);
		// Stopped at its first look: there is no such deployment to update.
		expect(failure((await update.installs.progress(ACCOUNT, "person-1")) as Install)?.id).toBe(
			"survey",
		);
		expect(await update.installs.giveWay("another-account")).toBe(false);
		expect(await update.installs.giveWay(ACCOUNT)).toBe(true);
		expect(update.storage.size).toBe(0);
		expect(await update.installs.progress(ACCOUNT, "person-1")).toBeNull();
		// An install that stopped keeps what it knows it made, to carry on or remove.
		const install = object(fakeCloudflare());
		await start(install.installs);
		await install.drive(10 * 60_000);
		expect(await install.installs.giveWay(ACCOUNT)).toBe(false);
		expect(install.storage.has("state")).toBe(true);
	});
});

describe("uninstalling", () => {
	/** A finished install of acme, beside another deployment whose names start alike. */
	async function installed() {
		const cloudflare = fakeCloudflare();
		const { made } = cloudflare;
		made.buckets.add("acme-analytics-events");
		made.streams.push({ id: "other-stream", name: "acme_analytics_events" });
		made.tokens.push({ id: "other-token", name: "acme-analytics-tables", policies: [] });
		made.workflows.set("acme-analytics-batch-exports", "acme-analytics");
		made.scripts.set("acme-analytics", []);
		const state = begin();
		await run(state, cloudflare);
		expect(finished(installOf(state))).toBe(true);
		cloudflare.write();
		return cloudflare;
	}
	const api = (cloudflare: ReturnType<typeof fakeCloudflare>) =>
		rest("token", ACCOUNT, cloudflare.fetch);

	it("removes what the install made, keeping the data unless asked, and nothing of another deployment", async () => {
		const cloudflare = await installed();
		const { made } = cloudflare;
		const removed = await uninstall(api(cloudflare), {
			name: "acme",
			tables: RELEASE.tables,
			data: false,
		});
		expect(removed).toEqual(
			expect.arrayContaining([
				"container application acme-dailyjob",
				"workflow acme-batch-exports",
				"Worker acme-auth",
				"Worker acme",
				`pipeline ${EVENTS.pipeline}`,
				`sink ${EVENTS.sink}`,
				`stream ${EVENTS.stream}`,
				"queue consumer acme of acme-ingest",
				"queue consumer acme of acme-destinations",
				"queue consumer acme of acme-destinations-dlq",
				"queue acme-ingest",
				"queue acme-ingest-dlq",
				"queue acme-destinations",
				"queue acme-destinations-dlq",
				"token acme-tables",
				"token acme-updates",
			]),
		);
		expect(made.applications).toEqual([]);
		expect(made.consumers).toEqual([]);
		expect(made.queues).toEqual([]);
		expect([...made.scripts.keys()]).toEqual(["acme-analytics"]);
		expect([...made.workflows.keys()]).toEqual(["acme-analytics-batch-exports"]);
		expect(made.streams.map((one) => one.name)).toEqual(["acme_analytics_events"]);
		expect(made.tokens.map((one) => one.name)).toEqual(["acme-analytics-tables"]);
		// The data stays.
		expect([...made.buckets].sort()).toEqual(["acme-analytics-events", "acme-events"]);
		expect(made.databases.map((one) => one.name)).toEqual(["acme-auth"]);

		// Installed again by the same name, by a release whose events have a column more: the
		// kept tables carry on, widened, and its new sinks write to them.
		const newer: Release = {
			...RELEASE,
			tables: RELEASE.tables.map((table) =>
				table.table === "events"
					? {
							...table,
							fields: [...table.fields, { name: "plan", type: "string", required: true }],
						}
					: table,
			),
		};
		const again = begin();
		await run(again, cloudflare, { release: newer });
		const install = installOf(again);
		expect(finished(install)).toBe(true);
		expect(install.steps.find((step) => step.id === "tables")?.detail).toMatch(
			/Its history, kept from before, carries on$/u,
		);
		expect([...made.tables.keys()].filter((key) => key.startsWith("acme-events/")).sort()).toEqual([
			"acme-events/plovent.events",
			"acme-events/plovent.persons",
		]);
		// Optional, as Iceberg adds a column to a table with rows.
		expect(made.tables.get("acme-events/plovent.events")?.at(-1)).toMatchObject({
			name: "plan",
			required: false,
			type: "string",
		});
		expect(again.made.keeping).toEqual([]);
	});

	it("carries on a kept table an install that stopped had set aside and never moved back", async () => {
		const cloudflare = await installed();
		const { made } = cloudflare;
		await uninstall(api(cloudflare), { name: "acme", tables: RELEASE.tables, data: false });
		const history = made.tables.get("acme-events/plovent.events");
		expect(history).toBeDefined();
		// Installed again over its data: the events' table moved aside, and its sink refused.
		cloudflare.refuse(/^\/pipelines\/v1\/sinks$/u, 403, { method: "POST", times: 1 });
		const stopped = begin();
		await run(stopped, cloudflare);
		expect(failure(installOf(stopped))?.id).toBe("tables");
		const aside = [...made.tables.keys()].find((key) => key.endsWith("__kept"));
		expect(aside).toBeDefined();
		expect(made.tables.has((aside as string).replace(/__kept$/u, ""))).toBe(false);
		// What it made removed, as a stopped install's is: the data it found stays, set aside still.
		await uninstall(api(cloudflare), { name: "acme", tables: RELEASE.tables, data: false });
		expect(made.tables.has(aside as string)).toBe(true);
		// The next install, which knows nothing of that one, finds the table aside and carries
		// it on: back under its name before its sink writes, nothing left aside.
		const next = begin();
		await run(next, cloudflare);
		const install = installOf(next);
		expect(finished(install)).toBe(true);
		expect(install.steps.find((step) => step.id === "tables")?.detail).toMatch(
			/Its history, kept from before, carries on$/u,
		);
		expect([...made.tables.keys()].filter((key) => key.startsWith("acme-events/")).sort()).toEqual([
			"acme-events/plovent.events",
			"acme-events/plovent.persons",
		]);
		expect(made.tables.get((aside as string).replace(/__kept$/u, ""))).toBeDefined();
		expect(next.made.keeping).toEqual([]);
	});

	it("stops with words to act on where a table and one set aside from it are both there", async () => {
		const cloudflare = await installed();
		const { made } = cloudflare;
		await uninstall(api(cloudflare), { name: "acme", tables: RELEASE.tables, data: false });
		// As a table set aside and never moved back, then a new one written beside it, leave a bucket.
		made.tables.set(
			"acme-events/plovent.events__kept",
			structuredClone(made.tables.get("acme-events/plovent.events") ?? []),
		);
		const state = begin();
		await run(state, cloudflare);
		expect(failure(installOf(state))).toMatchObject({
			id: "tables",
			error:
				"acme-events holds both events and events__kept: delete the one you don't want, then try again",
		});
		// Neither was touched.
		expect(made.tables.has("acme-events/plovent.events")).toBe(true);
		expect(made.tables.has("acme-events/plovent.events__kept")).toBe(true);
	});

	it("tags what it makes as its own, keeping tags a piece had", async () => {
		const cloudflare = fakeCloudflare();
		const state = begin();
		await run(state, cloudflare);
		expect(finished(installOf(state))).toBe(true);
		expect(state.made.tagged?.sort()).toEqual([
			"auth",
			"bucket",
			"database",
			"dead-letters",
			"destinations-dead-letters",
			"ingest-queue",
			"queue",
			"urgent-queue",
			"worker",
		]);
		const ours = {
			"plovent-install": "install-1",
			"plovent-deployment": "acme",
			"plovent-release": "test",
		};
		expect(cloudflare.made.tags.get("worker:acme")).toEqual(ours);
		expect(cloudflare.made.tags.get("r2_bucket:acme-events")).toEqual(ours);
		expect(cloudflare.made.tags.get(`queue:${state.made.queueId}`)).toEqual(ours);
		expect(cloudflare.made.tags.get(`queue:${state.made.ingestQueueId}`)).toEqual(ours);
		expect(cloudflare.made.tags.get(`queue:${state.made.deadLettersId}`)).toEqual(ours);
		expect(cloudflare.made.tags.get(`d1_database:${state.made.databaseId}`)).toEqual(ours);
	});

	it("goes on untagged where the person left the tag scopes off", async () => {
		const cloudflare = fakeCloudflare();
		cloudflare.refuseTags();
		const state = begin();
		await run(state, cloudflare);
		expect(finished(installOf(state))).toBe(true);
		expect(state.made.tagged).toBeUndefined();
		expect(state.made.tagsNote).toMatch(/Authentication error/u);
	});

	it("leaves a token of its names it didn't make, and stops", async () => {
		const cloudflare = fakeCloudflare();
		cloudflare.made.tokens.push({ id: "theirs", name: "acme-tables", policies: [] });
		const state = begin();
		await run(state, cloudflare);
		expect(failure(installOf(state))).toMatchObject({
			id: "tokens",
			error: expect.stringMatching(/^This account already has a token named acme-tables/u),
		});
		expect(cloudflare.made.tokens.map((one) => one.id)).toEqual(["theirs"]);
	});

	it("finds a token of its names past the first page of an account's, to leave or to remove", async () => {
		// Sixty tokens of the account's own, so anything of acme's is listed on a later page.
		const others = Array.from({ length: 60 }, (_, at) => ({
			id: `other-${at}`,
			name: `other-${at}`,
			policies: [],
		}));
		const theirs = fakeCloudflare();
		theirs.made.tokens.push(...others, { id: "theirs", name: "acme-tables", policies: [] });
		const state = begin();
		await run(state, theirs);
		expect(failure(installOf(state))?.error).toMatch(/already has a token named acme-tables/u);
		expect(theirs.made.tokens).toHaveLength(61);
		// And an install's own, made after them, go with it.
		const cloudflare = fakeCloudflare();
		cloudflare.made.tokens.push(...others);
		await run(begin(), cloudflare);
		expect(cloudflare.made.tokens.length).toBeGreaterThan(60);
		await uninstall(api(cloudflare), { name: "acme", tables: RELEASE.tables, data: false });
		expect(cloudflare.made.tokens.map((one) => one.name)).toEqual(others.map((one) => one.name));
	});

	it("stops where the bucket holds a table of that name Pipelines didn't make", async () => {
		const cloudflare = fakeCloudflare();
		cloudflare.made.tables.set("acme-events/plovent.persons", [
			{ id: 1, name: "id", required: true, type: "string" },
		]);
		const state = begin();
		await run(state, cloudflare);
		expect(failure(installOf(state))).toMatchObject({
			id: "tables",
			error:
				"acme-events already holds a table plovent.persons Plovent can't take over (Pipelines didn't make it): move or delete it, then try again",
		});
	});

	it("removes the data when asked, and finds nothing more to remove the second time", async () => {
		const cloudflare = await installed();
		cloudflare.made.uploads.push({
			bucket: "acme-events",
			key: "__r2_data_catalog/t/data/half.parquet",
			uploadId: "u1",
		});
		const input = { name: "acme", tables: RELEASE.tables, data: true, fetch: cloudflare.fetch };
		const removed = await uninstall(api(cloudflare), input);
		expect(removed).toEqual(
			expect.arrayContaining([
				"database acme-auth",
				"catalog of acme-events",
				"bucket acme-events",
			]),
		);
		expect([...cloudflare.made.buckets]).toEqual(["acme-analytics-events"]);
		// Its half-done upload aborted by a token for that bucket alone, gone after.
		expect(cloudflare.made.uploads).toEqual([]);
		expect(cloudflare.made.tokens.map((one) => one.name)).toEqual(["acme-analytics-tables"]);
		expect(cloudflare.made.databases).toEqual([]);
		// Its tables dropped, which disabling the catalog alone would have left.
		expect(cloudflare.made.tables).toEqual(new Map());
		expect(await uninstall(api(cloudflare), input)).toEqual([]);

		// So the same name installs again from nothing.
		const again = begin();
		await run(again, cloudflare);
		expect(finished(installOf(again))).toBe(true);
	});
});

describe("an update, against a stand-in Cloudflare", () => {
	/** A later release: persons gains a column, and the edge Worker a setting. */
	const LATER: Release = {
		...RELEASE,
		version: "test-2",
		edge: {
			...RELEASE.edge,
			metadata: {
				...RELEASE.edge.metadata,
				bindings: [
					...(RELEASE.edge.metadata.bindings as Binding[]),
					{ type: "plain_text", name: "NEW_SETTING", text: "on" },
				],
			},
		},
		tables: RELEASE.tables.map((table) =>
			table.binding === "PERSONS"
				? { ...table, fields: [...table.fields, { name: "email", type: "string" }] }
				: table,
		),
	};
	const LATER_PERSONS = tablePartsOf("acme", LATER.tables[1] as Release["tables"][number]);

	/** acme, installed from RELEASE, each table written to once. */
	const installed = async () => {
		const cloudflare = fakeCloudflare();
		const state = begin();
		const clock = { now: 0 };
		await run(state, cloudflare, { clock });
		expect(finished(installOf(state))).toBe(true);
		cloudflare.write();
		const serving = { edge: cloudflare.servingOf("acme"), auth: cloudflare.servingOf("acme-auth") };
		const streamOf = (name: string) => cloudflare.made.streams.find((one) => one.name === name)?.id;
		return { cloudflare, clock, serving, streamOf, calls: cloudflare.calls.length };
	};
	const beginUpdate = (now: number) =>
		newInstall({
			id: "update-1",
			kind: "update",
			accountId: ACCOUNT,
			name: "acme",
			location: "eu",
			release: "https://releases.example/test-2/",
			made: nothingMade(),
			now,
		});
	/** The version a Worker serves, its bindings by name. */
	const bindingsOf = (cloudflare: ReturnType<typeof fakeCloudflare>, script: string) => {
		const version = cloudflare.made.versions
			.get(script)
			?.find((one) => one.id === cloudflare.servingOf(script));
		return Object.fromEntries(
			((version?.metadata.bindings ?? []) as Binding[]).map((binding) => [binding.name, binding]),
		);
	};
	const posted = (cloudflare: ReturnType<typeof fakeCloudflare>, from: number, path: RegExp) =>
		cloudflare.calls.slice(from).filter((call) => call.method === "POST" && path.test(call.path));

	it("makes changed tables anew beside the old, serves the new once they answer, and lets the old go once drained", async () => {
		const { cloudflare, clock, serving, streamOf, calls } = await installed();
		const events = streamOf(EVENTS.stream);
		const persons = streamOf(PERSONS.stream);
		// A project added since it was installed, which the update keeps.
		const projects = bindingsOf(cloudflare, "acme").PROJECTS as Binding;
		projects.json = [...(projects.json as unknown[]), { id: "shop", token: "phc_shop" }];

		const state = beginUpdate(clock.now);
		await run(state, cloudflare, { clock, release: LATER });
		const update = installOf(state);
		expect(finished(update)).toBe(true);
		expect(update.update).toEqual({ from: "test", to: "test-2" });

		// New versions serve, bound to the unchanged events stream and the new persons one.
		expect(cloudflare.servingOf("acme")).not.toBe(serving.edge);
		expect(cloudflare.servingOf("acme-auth")).not.toBe(serving.auth);
		const bindings = bindingsOf(cloudflare, "acme");
		expect(bindings.STREAM?.stream).toBe(events);
		expect(bindings.PERSONS?.stream).toBe(streamOf(LATER_PERSONS.stream));
		// What it was given stays as it was; what the release adds is there; no secret is sent again.
		expect(bindings.PROJECTS?.json).toEqual(projects.json);
		expect(bindings.JURISDICTION?.text).toBe("eu");
		expect(bindings.NEW_SETTING?.text).toBe("on");
		expect(Object.values(bindings).filter((one) => one.type === "secret_text")).toEqual([]);
		// How its Durable Objects take new code goes with each deployment, as a version can't carry it.
		expect(
			posted(cloudflare, calls, /\/deployments$/u).map(
				(call) => (call.body as { code_update_strategy?: unknown }).code_update_strategy,
			),
		).toEqual([
			undefined,
			{ mode: "deferred", max_delay: 300 },
			undefined,
			{ mode: "deferred", max_delay: 300 },
		]);
		// Each asked at none of the traffic first, then given all of it.
		expect(
			posted(cloudflare, calls, /\/deployments$/u).map((call) =>
				(call.body as { versions: { percentage: number }[] }).versions.map((one) => one.percentage),
			),
		).toEqual([[0, 100], [0, 100], [100], [100]]);
		// The persons table carried on, widened: its history stays.
		expect(
			cloudflare.made.tables.get("acme-events/plovent.persons")?.map((one) => one.name),
		).toEqual(["__ingest_ts", "id", "email"]);
		// The new sink writes with a token made for it; the install's stays for the others.
		expect(cloudflare.made.tokens.filter((one) => one.name === "acme-tables")).toHaveLength(2);
		// The old persons stream, sink and pipeline went, once drained; the events one stays.
		expect(cloudflare.made.streams.map((one) => one.id)).toEqual(
			expect.arrayContaining([events, streamOf(LATER_PERSONS.stream)]),
		);
		expect(cloudflare.made.streams.map((one) => one.id)).not.toContain(persons);
		expect(cloudflare.made.sinks.map((one) => one.name)).not.toContain(PERSONS.sink);
		expect(cloudflare.made.pipelines.map((one) => one.name)).not.toContain(PERSONS.pipeline);
		expect(clock.now).toBeGreaterThanOrEqual((state.made.updating?.switched ?? 0) + DRAIN_MS);
		// Found again as running the new release, its schedule set.
		expect(cloudflare.made.scriptTags.get("acme")).toEqual([
			"plovent:deployment",
			"plovent-release-test-2",
		]);
		expect(cloudflare.made.schedules.get("acme")).toEqual(["15 * * * *"]);
	});

	it("gives settings nobody changed the release's value, and keeps those the person set", async () => {
		const { cloudflare, clock } = await installed();
		const projects = bindingsOf(cloudflare, "acme").PROJECTS as Binding;
		projects.json = [...(projects.json as unknown[]), { id: "shop", token: "phc_shop" }];
		const shipped = (bindings: Binding[]) =>
			Object.fromEntries(
				bindings.flatMap((one) =>
					one.type === "plain_text"
						? [[one.name, [one.text]]]
						: one.type === "json"
							? [[one.name, [one.json]]]
							: [],
				),
			);
		// PUBLIC_URL's default moves, as a release might: untouched, it follows.
		const moved: Release = {
			...LATER,
			edge: {
				...LATER.edge,
				metadata: {
					...LATER.edge.metadata,
					bindings: (LATER.edge.metadata.bindings as Binding[]).map((one) =>
						one.name === "PUBLIC_URL" ? { ...one, text: "{{url}}/" } : one,
					),
				},
			},
			defaults: {
				edge: {
					...shipped(RELEASE.edge.metadata.bindings as Binding[]),
					PUBLIC_URL: ["{{url}}", "{{url}}/"],
				},
				auth: shipped(RELEASE.auth.metadata.bindings as Binding[]),
			},
		};
		const state = beginUpdate(clock.now);
		await run(state, cloudflare, { clock, release: moved });
		expect(finished(installOf(state))).toBe(true);
		const bindings = bindingsOf(cloudflare, "acme");
		expect(bindings.PUBLIC_URL?.text).toBe("https://acme.acme.workers.dev/");
		expect(bindings.PROJECTS?.json).toEqual(projects.json);
		expect(bindings.JURISDICTION?.text).toBe("eu");
		expect(state.made.updating?.customized).toEqual(["PROJECTS"]);
		expect(installOf(state).steps.find((one) => one.id === "workers")?.detail).toMatch(
			/Kept as you set them: PROJECTS$/u,
		);
	});

	it("lets go of a token an update made once no sink writes with it, keeping the install's", async () => {
		const { cloudflare, clock } = await installed();
		await run(beginUpdate(clock.now), cloudflare, { clock, release: LATER });
		const tablesTokens = () =>
			cloudflare.made.tokens.filter((one) => one.name === "acme-tables").map((one) => one.id);
		const [install, first] = tablesTokens();
		expect(tablesTokens()).toHaveLength(2);
		// Persons changes again: its new sink writes with a newer token, and the first's has none.
		const again: Release = {
			...LATER,
			version: "test-3",
			tables: LATER.tables.map((table) =>
				table.binding === "PERSONS"
					? { ...table, fields: [...table.fields, { name: "name", type: "string" }] }
					: table,
			),
		};
		await run({ ...beginUpdate(clock.now), id: "update-2" }, cloudflare, { clock, release: again });
		const left = tablesTokens();
		expect(left).toHaveLength(2);
		expect(left).toContain(install);
		expect(left).not.toContain(first);
	});

	it("refuses a Worker that lost its tables' token, which only installing makes", async () => {
		const { cloudflare, clock } = await installed();
		cloudflare.made.kept.get("acme")?.delete("R2_CATALOG_TOKEN");
		const state = beginUpdate(clock.now);
		await run(state, cloudflare, { clock, release: LATER });
		expect(failure(installOf(state))?.error).toMatch(
			/lost R2_CATALOG_TOKEN,.* install acme again/u,
		);
	});

	it("makes nothing anew where nothing changed, and lets nothing go", async () => {
		const { cloudflare, clock, calls } = await installed();
		const state = beginUpdate(clock.now);
		await run(state, cloudflare, { clock });
		expect(finished(installOf(state))).toBe(true);
		expect(posted(cloudflare, calls, /^\/(tokens|pipelines)/u)).toEqual([]);
		expect(cloudflare.calls.slice(calls).filter((call) => call.method === "DELETE")).toEqual([]);
	});

	it("adds the product streams and evaluation queue when upgrading a core install", async () => {
		const { cloudflare, clock } = await installed();
		const { made } = cloudflare;
		const find = () => made.queues.find((q) => q.queue_name === "acme-evaluations");
		expect(find()).toBeUndefined();
		const release = structuredClone(LATER);
		const bindings = release.edge.metadata.bindings as Binding[];
		bindings.push({ type: "queue", name: "EVALUATIONS_QUEUE", queue_name: "{{name}}-evaluations" });
		const added = [
			{ binding: "PERSON_DISTINCT_IDS", table: "person_distinct_ids" },
			{ binding: "REVENUE_EVENTS", table: "person_event_revenue" },
		].map((table) => ({
			...table,
			namespace: "plovent",
			fields: [{ name: "project_id", type: "string", required: true }],
		}));
		release.tables = [...release.tables, ...added];
		for (const { binding } of added)
			bindings.push({ type: "pipelines", name: binding, stream: "{{stream:" + binding + "}}" });
		const state = beginUpdate(clock.now);
		await run(state, cloudflare, { clock, release });
		expect(finished(installOf(state))).toBe(true);
		const active = bindingsOf(cloudflare, "acme");
		expect(active.EVALUATIONS_QUEUE?.queue_name).toBe("acme-evaluations");
		for (const table of added) {
			const stream = made.streams.find((one) => one.name === tablePartsOf("acme", table).stream);
			expect(stream).toBeDefined();
			expect(active[table.binding]?.stream).toBe(stream?.id);
		}
		expect(find()).toMatchObject({ jurisdiction: "eu" });
		expect(made.consumers.filter((c) => c.queue_id === find()?.queue_id)).toMatchObject([
			{ script: "acme", settings: { batch_size: 100, max_retries: 3, max_wait_time_ms: 2000 } },
		]);
	});
	it("gives an install made before the urgent queue the queue and its consumer", async () => {
		const { cloudflare, clock } = await installed();
		const urgent = cloudflare.made.queues.find((one) => one.queue_name === "acme-ingest-urgent");
		cloudflare.made.queues.splice(cloudflare.made.queues.indexOf(urgent as never), 1);
		cloudflare.made.consumers.splice(
			cloudflare.made.consumers.findIndex((one) => one.queue_id === urgent?.queue_id),
			1,
		);
		const state = beginUpdate(clock.now);
		await run(state, cloudflare, { clock });
		expect(finished(installOf(state))).toBe(true);
		const made = cloudflare.made.queues.find((one) => one.queue_name === "acme-ingest-urgent");
		expect(made).toMatchObject({ jurisdiction: "eu" });
		expect(
			cloudflare.made.consumers.filter((one) => one.queue_id === made?.queue_id),
		).toMatchObject([{ script: "acme", settings: { batch_size: 25, max_wait_time_ms: 0 } }]);
	});

	it("gives a deployment made before the destinations queue had dead letters their queue, its consumers and its bucket rule", async () => {
		const { cloudflare, clock } = await installed();
		const { made } = cloudflare;
		const idOf = (name: string) => made.queues.find((one) => one.queue_name === name)?.queue_id;
		const consumerOf = (name: string) =>
			made.consumers
				.filter((one) => one.queue_id === idOf(name))
				.map(({ script, dead_letter_queue, settings }) => ({
					script,
					dead_letter_queue,
					settings,
				}));
		// As it was installed then: no such queue, its destinations retried three times and dropped,
		// and no rule for what is kept of them in the bucket.
		made.consumers.splice(
			made.consumers.findIndex((one) => one.queue_id === idOf("acme-destinations-dlq")),
			1,
		);
		made.queues.splice(
			made.queues.findIndex((one) => one.queue_name === "acme-destinations-dlq"),
			1,
		);
		const old = made.consumers.find((one) => one.queue_id === idOf("acme-destinations"));
		Object.assign(old as object, {
			dead_letter_queue: null,
			settings: { batch_size: 100, max_retries: 3, max_wait_time_ms: 2000 },
		});
		// And ingest's dead letters tried again at once, before they waited an hour.
		Object.assign(
			made.consumers.find((one) => one.queue_id === idOf("acme-ingest-dlq")) as object,
			{ settings: { batch_size: 100, max_retries: 100, max_wait_time_ms: 5000 } },
		);
		const release: Release = {
			...LATER,
			expiry: [
				...LATER.expiry,
				{ id: "destinations-dead", prefix: "destinations/dead/", days: 90 },
				{ id: "destinations-spill", prefix: "destinations/spill/", days: 19 },
			],
		};
		const asItShouldBe = () => {
			expect(made.queues.find((one) => one.queue_name === "acme-destinations-dlq")).toMatchObject({
				jurisdiction: "eu",
				settings: { message_retention_period: 1_209_600 },
			});
			expect(consumerOf("acme-destinations")).toEqual([
				{
					script: "acme",
					dead_letter_queue: "acme-destinations-dlq",
					settings: { batch_size: 100, max_retries: 5, max_wait_time_ms: 2000 },
				},
			]);
			const deadLetters = {
				script: "acme",
				dead_letter_queue: null,
				settings: { batch_size: 100, max_retries: 100, max_wait_time_ms: 5000, retry_delay: 3600 },
			};
			expect(consumerOf("acme-destinations-dlq")).toEqual([deadLetters]);
			expect(consumerOf("acme-ingest-dlq")).toEqual([deadLetters]);
			for (const [id, prefix, days] of [
				["destinations-dead", "destinations/dead/", 90],
				["destinations-spill", "destinations/spill/", 19],
			] as const)
				expect(made.lifecycle.get("acme-events")).toContainEqual(
					expect.objectContaining({
						id,
						conditions: { prefix },
						deleteObjectsTransition: { condition: { type: "Age", maxAge: days * 86_400 } },
					}),
				);
			expect(made.queues.map((one) => one.queue_name).sort()).toEqual([
				"acme-destinations",
				"acme-destinations-dlq",
				"acme-ingest",
				"acme-ingest-dlq",
				"acme-ingest-urgent",
			]);
			expect(made.consumers).toHaveLength(5);
		};
		// Stopped once as the queue's own consumer is set again, after its dead letters' was made.
		cloudflare.refuse(/^\/queues\/[^/]+\/consumers\/[^/]+$/u, 403, { method: "PUT", times: 1 });
		const state = beginUpdate(clock.now);
		const before = cloudflare.calls.length;
		await run(state, cloudflare, { clock, release });
		expect(failure(installOf(state))?.id).toBe("workers");
		// Never naming a queue that isn't there: as it was, with its dead letters' queue beside it.
		expect(consumerOf("acme-destinations")).toMatchObject([{ dead_letter_queue: null }]);
		expect(idOf("acme-destinations-dlq")).toBeDefined();
		expect(carryOn(state, clock.now)).toBe(true);
		await run(state, cloudflare, { clock, release });
		expect(finished(installOf(state))).toBe(true);
		asItShouldBe();
		// The queue before either consumer, and its dead letters' consumer before it is named.
		const calls = cloudflare.calls.slice(before);
		const at = (which: (call: Call) => boolean) => calls.findIndex(which);
		const queued = at(
			(call) =>
				call.method === "POST" &&
				call.path === "/queues" &&
				(call.body as { queue_name?: string }).queue_name === "acme-destinations-dlq",
		);
		const consumed = at(
			(call) =>
				call.method === "POST" &&
				call.path === `/queues/${idOf("acme-destinations-dlq")}/consumers`,
		);
		const named = at(
			(call) =>
				call.method === "PUT" &&
				call.path.startsWith(`/queues/${idOf("acme-destinations")}/consumers/`),
		);
		expect(queued).toBeGreaterThan(-1);
		expect(queued).toBeLessThan(consumed);
		expect(consumed).toBeLessThan(named);
		// Run again, it finds all of it there: nothing made or set twice.
		const again = cloudflare.calls.length;
		const second = beginUpdate(clock.now);
		await run(second, cloudflare, { clock, release });
		expect(finished(installOf(second))).toBe(true);
		asItShouldBe();
		expect(
			cloudflare.calls
				.slice(again)
				.filter((call) => /^\/queues(\/|$)/u.test(call.path) && call.method !== "GET"),
		).toEqual([]);
	});

	it("refuses before changing anything where the account has no room for the new tables beside the old", async () => {
		const { cloudflare, clock, calls } = await installed();
		for (let i = 0; i < 18; i++)
			cloudflare.made.streams.push({ id: `other${i}`, name: `other_${i}` });
		const state = beginUpdate(clock.now);
		await run(state, cloudflare, { clock, release: LATER });
		const stopped = failure(installOf(state));
		expect(stopped?.id).toBe("survey");
		expect(stopped?.error).toMatch(/makes 1 streams .* holds 20 .* delete 1/u);
		expect(cloudflare.calls.slice(calls).filter((call) => call.method !== "GET")).toEqual([]);
	});

	it("puts the old versions back where the new don't answer, the old streams still theirs, and carries on once put right", async () => {
		const { cloudflare, clock, serving, streamOf } = await installed();
		const persons = streamOf(PERSONS.stream);
		cloudflare.uploadsAnswer("broken");
		const state = beginUpdate(clock.now);
		await run(state, cloudflare, { clock, release: LATER });
		const stopped = failure(installOf(state));
		expect(stopped?.id).toBe("workers");
		expect(stopped?.error).toMatch(/didn't answer in five minutes, so the old one serves on/u);
		expect(cloudflare.made.deployed.get("acme")).toEqual([
			{ version_id: serving.edge, percentage: 100 },
		]);
		expect(cloudflare.made.deployed.get("acme-auth")).toEqual([
			{ version_id: serving.auth, percentage: 100 },
		]);
		expect(bindingsOf(cloudflare, "acme").PERSONS?.stream).toBe(persons);
		expect(streamOf(PERSONS.stream)).toBe(persons);

		cloudflare.uploadsAnswer("fine");
		expect(carryOn(state, clock.now)).toBe(true);
		await run(state, cloudflare, { clock, release: LATER });
		expect(finished(installOf(state))).toBe(true);
		expect(bindingsOf(cloudflare, "acme").PERSONS?.stream).toBe(streamOf(LATER_PERSONS.stream));
	});

	it("puts the old versions back where the new stop answering once they serve", async () => {
		const { cloudflare, clock, serving, streamOf } = await installed();
		const persons = streamOf(PERSONS.stream);
		cloudflare.uploadsAnswer("broken-serving");
		const state = beginUpdate(clock.now);
		await run(state, cloudflare, { clock, release: LATER });
		const stopped = failure(installOf(state));
		expect(stopped?.id).toBe("workers");
		expect(stopped?.error).toMatch(/the old one is back, on the tables it wrote to/u);
		expect(cloudflare.servingOf("acme")).toBe(serving.edge);
		expect(cloudflare.servingOf("acme-auth")).toBe(serving.auth);
		// Nothing let go: the old streams are the ones written to again.
		expect(streamOf(PERSONS.stream)).toBe(persons);
	});

	it("makes the secrets a release adds, and binds none it has", async () => {
		const { cloudflare, clock } = await installed();
		cloudflare.made.kept.get("acme")?.delete("ERASURE_TOKEN");
		const state = beginUpdate(clock.now);
		await run(state, cloudflare, { clock, release: LATER });
		expect(finished(installOf(state))).toBe(true);
		const uploaded = cloudflare.made.versions.get("acme")?.at(-1)?.metadata.bindings as Binding[];
		expect(uploaded.filter((one) => one.type === "secret_text").map((one) => one.name)).toEqual([
			"ERASURE_TOKEN",
		]);
		expect(cloudflare.made.kept.get("acme")).toContain("ERASURE_TOKEN");
	});

	it("deploys the edge Worker whole where a Durable Object class is added, as a version can't be", async () => {
		const { cloudflare, clock, calls } = await installed();
		const withClass: Release = {
			...LATER,
			edge: {
				...LATER.edge,
				metadata: {
					...LATER.edge.metadata,
					exports: { NotesDO: { type: "durable-object", storage: "sqlite" } },
				},
			},
		};
		const state = beginUpdate(clock.now);
		await run(state, cloudflare, { clock, release: withClass });
		expect(finished(installOf(state))).toBe(true);
		expect(state.made.updating?.whole).toBe(true);
		expect(posted(cloudflare, calls, /^\/workers\/scripts\/acme\/versions$/u)).toEqual([]);
		expect(posted(cloudflare, calls, /^\/workers\/scripts\/acme-auth\/versions$/u)).toHaveLength(1);
		expect(bindingsOf(cloudflare, "acme").PERSONS?.stream).toBeDefined();
	});

	it("refuses a release that retypes a column, before making anything or touching the Workers", async () => {
		const { cloudflare, clock, calls } = await installed();
		const retyped: Release = {
			...LATER,
			tables: RELEASE.tables.map((table) =>
				table.binding === "PERSONS"
					? { ...table, fields: [{ name: "id", type: "int64", required: true }] }
					: table,
			),
		};
		const state = beginUpdate(clock.now);
		await run(state, cloudflare, { clock, release: retyped });
		const stopped = failure(installOf(state));
		expect(stopped?.id).toBe("tables");
		expect(stopped?.error).toMatch(/can't carry on .* nothing was changed/u);
		expect(posted(cloudflare, calls, /^\/pipelines|\/versions$|\/deployments$/u)).toEqual([]);
	});

	it("waits for the person where a changed table needs a token they didn't let it make", async () => {
		const { cloudflare, clock } = await installed();
		const state = beginUpdate(clock.now);
		const kept: Kept = {};
		await run(state, cloudflare, { clock, release: LATER, mayMakeTokens: false, kept });
		expect(waitingOnYou(installOf(state))?.id).toBe("tables");
		expect(carryOn(state, clock.now)).toBe(true);
		await run(state, cloudflare, { clock, release: LATER, kept });
		expect(finished(installOf(state))).toBe(true);
	});

	it("rolls a changed image out to the daily job", async () => {
		const { cloudflare, clock } = await installed();
		const state = beginUpdate(clock.now);
		await run(state, cloudflare, {
			clock,
			release: { ...LATER, image: "docker.io/plovent/daily@sha256:def" },
		});
		expect(finished(installOf(state))).toBe(true);
		expect(cloudflare.made.applications[0]?.configuration?.image).toBe(
			"docker.io/plovent/daily@sha256:def",
		);
		expect(cloudflare.made.rollouts).toEqual([
			{
				application: cloudflare.made.applications[0]?.id,
				image: "docker.io/plovent/daily@sha256:def",
			},
		]);
	});

	it("refuses a Worker Plovent didn't install, and one part way through a gradual deployment", async () => {
		const { cloudflare, clock, serving } = await installed();
		cloudflare.made.deployed.set("acme", [
			{ version_id: serving.edge ?? "", percentage: 50 },
			{ version_id: "other", percentage: 50 },
		]);
		const gradual = beginUpdate(clock.now);
		await run(gradual, cloudflare, { clock, release: LATER });
		expect(failure(installOf(gradual))?.error).toMatch(/part way through a gradual deployment/u);

		cloudflare.made.scriptTags.set("acme", []);
		const untagged = beginUpdate(clock.now);
		await run(untagged, cloudflare, { clock, release: LATER });
		expect(failure(installOf(untagged))?.error).toMatch(/isn't a deployment Plovent installed/u);
	});
});

describe("removing a whole deployment", () => {
	const removal = (data: boolean, now: number) =>
		newInstall({
			id: "remove-1",
			kind: "remove",
			accountId: ACCOUNT,
			name: "acme",
			location: "auto",
			release: "https://releases.example/test/",
			made: { ...nothingMade(), removal: { data } },
			now,
		});
	const installed = async () => {
		const cloudflare = fakeCloudflare();
		const clock = { now: 0 };
		await run(begin(), cloudflare, { clock });
		cloudflare.write();
		return { cloudflare, clock };
	};

	it("removes all of it but its data, which installing again carries on", async () => {
		const { cloudflare, clock } = await installed();
		const state = removal(false, clock.now);
		await run(state, cloudflare, { clock });
		const shown = installOf(state);
		expect(finished(shown)).toBe(true);
		expect(shown.removal).toEqual({ data: false });
		expect([...cloudflare.made.scripts.keys()]).toEqual([]);
		expect(cloudflare.made.streams).toEqual([]);
		expect(cloudflare.made.queues).toEqual([]);
		expect(cloudflare.made.tokens.map((one) => one.name)).toEqual([]);
		expect([...cloudflare.made.buckets]).toEqual(["acme-events"]);
		expect(cloudflare.made.databases.map((one) => one.name)).toEqual(["acme-auth"]);
	});

	it("removes its data too where asked", async () => {
		const { cloudflare, clock } = await installed();
		const state = removal(true, clock.now);
		await run(state, cloudflare, { clock });
		expect(finished(installOf(state))).toBe(true);
		expect([...cloudflare.made.buckets]).toEqual([]);
		expect(cloudflare.made.databases).toEqual([]);
	});

	it("empties a bucket of any size a call an object where R2's S3 API refuses them a thousand a call, over as many turns as it takes, the rate limit met on the way waited out", async () => {
		const { cloudflare, clock } = await installed();
		cloudflare.s3Deletes("refused");
		cloudflare.made.objects.set(
			"acme-events",
			Array.from({ length: 1700 }, (_, at) => `plovent/events/data/${at} of 1700.parquet`),
		);
		cloudflare.refuse(/^\/r2\/buckets\/acme-events\/objects\//u, 429, {
			method: "DELETE",
			times: 8,
			retryAfter: 120,
		});
		const state = removal(true, clock.now);
		const began = clock.now;
		const { turns } = await run(state, cloudflare, { clock });
		expect(finished(installOf(state))).toBe(true);
		expect(cloudflare.made.objects.get("acme-events")).toEqual([]);
		expect([...cloudflare.made.buckets]).toEqual([]);
		// Twelve turns or more, where a step has six tries: none of them was one.
		expect(turns).toBeGreaterThanOrEqual(8 + Math.ceil(1700 / EMPTIED_A_TURN));
		expect(state.attempts).toBe(0);
		expect(clock.now - began).toBeGreaterThanOrEqual(8 * 120_000);
	});

	const objectDeletes = (cloudflare: ReturnType<typeof fakeCloudflare>) =>
		cloudflare.calls.filter(
			(call) =>
				call.method === "DELETE" && call.path.startsWith("/r2/buckets/acme-events/objects/"),
		);

	it("empties a bucket through R2's S3 API, a thousand objects a call, in one turn", async () => {
		const { cloudflare, clock } = await installed();
		const odd = ["a&b <c>.parquet", 'it\'s "quoted"', "line\rreturn", "tab\there", "ünï/côdé 🎈"];
		cloudflare.made.objects.set("acme-events", [
			...odd,
			...Array.from({ length: 2495 }, (_, at) => `plovent/events/data/${at}.parquet`),
		]);
		const state = removal(true, clock.now);
		const before = cloudflare.calls.length;
		const { turns } = await run(state, cloudflare, { clock });
		expect(finished(installOf(state))).toBe(true);
		expect(turns).toBe(1);
		expect(cloudflare.made.objects.get("acme-events")).toEqual([]);
		expect([...cloudflare.made.buckets]).toEqual([]);
		// Three calls for 2,500 objects, each key said as XML says it; none deleted a call each.
		expect(cloudflare.made.s3Deletes).toEqual([1000, 1000, 500]);
		expect(objectDeletes(cloudflare)).toEqual([]);
		// The token it signed them with was this bucket's alone, and is gone.
		const tokens = cloudflare.calls
			.slice(before)
			.filter((call) => call.method === "POST" && call.path === "/tokens");
		expect(tokens.map((call) => (call.body as { name: string }).name)).toEqual([
			"acme-events-uninstall",
		]);
		expect(cloudflare.made.tokens).toEqual([]);
	});

	it("goes on in the next turn past fifty thousand objects, a token for each turn", async () => {
		const { cloudflare, clock } = await installed();
		cloudflare.made.objects.set(
			"acme-events",
			Array.from({ length: BATCHES_A_TURN * 1000 + 1200 }, (_, at) => `data/${at}.parquet`),
		);
		const state = removal(true, clock.now);
		const before = cloudflare.calls.length;
		const { turns } = await run(state, cloudflare, { clock });
		expect(finished(installOf(state))).toBe(true);
		expect(turns).toBe(2);
		expect(cloudflare.made.s3Deletes).toHaveLength(BATCHES_A_TURN + 2);
		expect(objectDeletes(cloudflare)).toEqual([]);
		expect(state.attempts).toBe(0);
		const made = cloudflare.calls
			.slice(before)
			.filter((call) => call.method === "POST" && call.path === "/tokens");
		expect(made).toHaveLength(2);
		expect(cloudflare.made.tokens).toEqual([]);
		expect([...cloudflare.made.buckets]).toEqual([]);
	});

	it("deletes a call each what a thousand-a-call delete could not name or said it could not delete", async () => {
		const { cloudflare, clock } = await installed();
		// A control character XML can't carry, and a key S3 answers an error for.
		const unsayable = "data/\u0001.parquet";
		cloudflare.made.stuck.add("data/7.parquet");
		cloudflare.made.objects.set("acme-events", [
			unsayable,
			...Array.from({ length: 40 }, (_, at) => `data/${at}.parquet`),
		]);
		const state = removal(true, clock.now);
		await run(state, cloudflare, { clock });
		expect(finished(installOf(state))).toBe(true);
		expect(cloudflare.made.objects.get("acme-events")).toEqual([]);
		// Forty named in one call; the two it left deleted through Cloudflare's own API.
		expect(cloudflare.made.s3Deletes).toEqual([40]);
		expect(objectDeletes(cloudflare).map((call) => decodeURIComponent(call.path))).toEqual([
			`/r2/buckets/acme-events/objects/${unsayable}`,
			"/r2/buckets/acme-events/objects/data/7.parquet",
		]);
		expect([...cloudflare.made.buckets]).toEqual([]);
	});

	it("goes a call an object where R2 says it deleted what is still there, or the sign-in may make no token", async () => {
		const lying = await installed();
		lying.cloudflare.s3Deletes("lying");
		lying.cloudflare.made.objects.set(
			"acme-events",
			Array.from({ length: 30 }, (_, at) => `data/${at}.parquet`),
		);
		const first = removal(true, lying.clock.now);
		await run(first, lying.cloudflare, { clock: lying.clock });
		expect(finished(installOf(first))).toBe(true);
		// Asked once, believed once: listed again, they went a call each.
		expect(lying.cloudflare.made.s3Deletes).toEqual([30]);
		expect(objectDeletes(lying.cloudflare)).toHaveLength(30);
		expect([...lying.cloudflare.made.buckets]).toEqual([]);

		const tokenless = await installed();
		tokenless.cloudflare.refuse(/^\/tokens$/u, 403, { method: "POST" });
		tokenless.cloudflare.made.objects.set(
			"acme-events",
			Array.from({ length: 30 }, (_, at) => `data/${at}.parquet`),
		);
		const second = removal(true, tokenless.clock.now);
		await run(second, tokenless.cloudflare, { clock: tokenless.clock });
		expect(finished(installOf(second))).toBe(true);
		expect(tokenless.cloudflare.made.s3Deletes).toEqual([]);
		expect(objectDeletes(tokenless.cloudflare)).toHaveLength(30);
		expect([...tokenless.cloudflare.made.buckets]).toEqual([]);
	});

	it("tries again where R2 is busy, and lets go of a token a turn left behind", async () => {
		const { cloudflare, clock } = await installed();
		cloudflare.made.objects.set(
			"acme-events",
			Array.from({ length: 1500 }, (_, at) => `data/${at}.parquet`),
		);
		// A turn that ended before its token was deleted, as an object evicted mid-turn leaves one.
		cloudflare.made.tokens.push({ id: "left", name: "acme-events-uninstall", policies: [] });
		cloudflare.s3Refuse(503, "ServiceUnavailable", 2);
		const state = removal(true, clock.now);
		const { turns } = await run(state, cloudflare, { clock });
		expect(finished(installOf(state))).toBe(true);
		// Two tries R2 was busy for, then the one that emptied it.
		expect(turns).toBe(3);
		expect(cloudflare.made.s3Deletes).toEqual([1000, 500]);
		expect(objectDeletes(cloudflare)).toEqual([]);
		expect(cloudflare.made.tokens).toEqual([]);
		expect([...cloudflare.made.buckets]).toEqual([]);
	});

	it("removes the streams its Worker writes to, though another release's columns named them", async () => {
		const { cloudflare, clock } = await installed();
		const persons = cloudflare.made.streams.find((one) => one.name === PERSONS.stream);
		const other: Release = {
			...RELEASE,
			tables: RELEASE.tables.map((table) =>
				table.binding === "PERSONS"
					? { ...table, fields: [...table.fields, { name: "email", type: "string" }] }
					: table,
			),
		};
		const state = removal(false, clock.now);
		await run(state, cloudflare, { clock, release: other });
		expect(finished(installOf(state))).toBe(true);
		expect(cloudflare.made.streams).not.toContainEqual(persons);
		expect(cloudflare.made.streams).toEqual([]);
	});

	it("starts in its own object for a deployment the account has, its name held while it runs", async () => {
		const cloudflare = fakeCloudflare();
		const started: unknown[] = [];
		const lists = new Map<string, ListedInstall[]>();
		const api = cloudflareApi(
			{
				clientId: "c",
				clientSecret: "s",
				installer: {
					namespace: {
						idFromName: (name) => name,
						get: () => ({
							start: async () => {},
							update: async () => {},
							removeDeployment: async (input) => {
								started.push(input);
							},
							progress: async () => null,
							carryOn: async () => true,
							revealAdminToken: async () => null,
							ownerLink: async () => null,
							remove: async () => true,
							giveWay: async () => false,
						}),
					},
					lists: {
						idFromName: (name) => name,
						get: (id) => ({
							entries: async () => lists.get(id as string) ?? [],
							claim: async (entry) => {
								lists.set(id as string, [...(lists.get(id as string) ?? []), entry]);
								return null;
							},
							drop: async () => {},
						}),
					},
					release: "https://releases.example/",
				},
			},
			(async (input: RequestInfo | URL, init?: RequestInit) =>
				urlOf(input) === "https://releases.example/latest.json"
					? Response.json({ version: "v2" })
					: cloudflare.fetch(input, init)) as typeof fetch,
		);
		const account = {
			id: ACCOUNT,
			name: "Acme",
			plan: "unknown" as const,
			canDeploy: true,
			deployments: [{ name: "acme", url: "https://acme.acme.workers.dev" }],
		};
		const grant = { token: "token", expiresAt: 3_600_000, scopes: [] };
		const id = await api.uninstall(grant, account, { name: "acme", data: true, by: "p1" });
		// The newest release's own URL, kept to its end, whatever is published meanwhile.
		expect(started).toEqual([
			expect.objectContaining({
				id,
				name: "acme",
				data: true,
				by: "p1",
				release: "https://releases.example/v2/",
			}),
		]);
		expect(lists.get(ACCOUNT)?.map((one) => one.name)).toEqual(["acme"]);
		await expect(
			api.uninstall(grant, account, { name: "other", data: false, by: "p1" }),
		).rejects.toThrow(/no deployment named other/u);
	});
});
