/**
 * A release: what an install puts in an account, built once from the
 * repository (the two Workers as `wrangler deploy --dry-run --outfile`
 * writes their uploads, auth's migrations and static files, the loop's
 * tables) and published for every install to read. Wherever a Worker's
 * metadata names something an account makes, it holds a placeholder,
 * `{{name}}`, `{{stream:STREAM}}`, which the install fills with what it made.
 */

/** One table of the loop: a stream, its sink and the pipeline between them. */
export interface ReleaseTable {
	/** The Worker binding that sends to its stream. */
	binding: string;
	/** The Iceberg table, under `namespace`. */
	table: string;
	namespace: string;
	/** The stream's schema: `infra/*-schema.json`'s `fields`. */
	fields: readonly { name: string; type: string; required?: boolean }[];
}

/** A file published with the release, by where it is kept. */
export interface ReleaseFile {
	/** The name it is uploaded as: a module's, or an asset's path. */
	name: string;
	/** Where the release keeps it. */
	key: string;
	/** A module's content type; an asset's comes from its name. */
	type?: string;
}

/** A static file of a Worker's, with the hash Cloudflare's assets upload asks for. */
export interface ReleaseAsset extends ReleaseFile {
	hash: string;
	size: number;
}

export interface WorkerBundle {
	/** The upload's metadata, placeholders in it. */
	metadata: Record<string, unknown>;
	modules: readonly ReleaseFile[];
	assets?: { files: readonly ReleaseAsset[]; config?: Record<string, unknown> };
}

export interface Release {
	version: string;
	/**
	 * The licence its files are under, as an SPDX name, and whose they are: the
	 * licence's text and the notices lie beside it (`LICENSE`, `NOTICE`). Missing
	 * from the first release (fcfcc4a5), which said nothing of either.
	 */
	license?: string;
	copyright?: string;
	/** The daily job's image: public on Docker Hub, pinned by its digest. */
	image: string;
	/** The daily job's container: the Durable Object class it runs beside, and its size. */
	daily: { className: string; instanceType: string };
	edge: WorkerBundle;
	auth: WorkerBundle;
	/**
	 * The Worker that serves a deployment's capture from a site's own domain
	 * (apps/capture, installer/capture.ts), bound to `{{name}}`. Missing from
	 * releases before 2026-11-05, which can't serve it.
	 */
	capture?: WorkerBundle;
	/**
	 * The edge Worker's schedules (its hourly sweep), which an upload doesn't
	 * carry. Missing from releases before 2026-11-03, whose installs had none.
	 */
	crons?: readonly string[];
	/**
	 * Every value each Worker's plain and JSON bindings have shipped with, by
	 * name, this release's among them (infra/released-defaults.json): a
	 * deployment's value found here was never changed, so an update gives it
	 * this release's. Missing from releases before 2026-11-03, whose updates
	 * keep every value.
	 */
	defaults?: Readonly<Record<"edge" | "auth", Readonly<Record<string, readonly unknown[]>>>>;
	/** auth's D1 migrations, in the order they are applied. */
	migrations: readonly { name: string; sql: string }[];
	tables: readonly ReleaseTable[];
	/** How long recordings' blocks are kept, by the prefix they are written under (REPLAY.md §4). */
	expiry: readonly { id: string; prefix: string; days: number }[];
}

/** Where a release is read from: its manifest, and the files it names. */
export interface ReleaseStore {
	release(): Promise<Release>;
	file(key: string): Promise<Blob>;
}

/** The release didn't answer, or answered busy: worth another try. */
export class ReleaseUnanswered extends Error {}

/** `key` beside `base`, as a directory's. */
const keyAt = (base: string, key: string) =>
	new URL(key, base.endsWith("/") ? base : `${base}/`).toString();

/** What's published at `url`, or the reason it wasn't read: worth another try, or not. */
async function readAt(url: string, what: string, fetcher: typeof fetch) {
	let response: Response;
	try {
		response = await fetcher(url);
	} catch (error) {
		throw new ReleaseUnanswered(
			`The release didn't answer: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (response.status >= 500 || response.status === 429)
		throw new ReleaseUnanswered(`The release's ${what} answered ${response.status}`);
	if (!response.ok) throw new Error(`The release's ${what} answered ${response.status}`);
	return response;
}

/** A release published at a URL: `release.json`, and each file at its key beside it. */
export function releaseAt(base: string, fetcher: typeof fetch = fetch): ReleaseStore {
	const read = (key: string) => readAt(keyAt(base, key), key, fetcher);
	return {
		release: async () => (await read("release.json")).json(),
		file: async (key) => (await read(key)).blob(),
	};
}

/**
 * A release's version as it's published: one segment of a URL's path, and
 * what a Worker's tag says back unchanged (install.ts's `releaseTag`), so in
 * lowercase letters, digits, dots and dashes. A version with a capital or an
 * underscore would read as another once tagged, and its deployments as
 * behind it for good.
 */
export const VERSION = /^[a-z0-9][a-z0-9.-]*$/u;

/**
 * The newest release where releases are published (`RELEASES_URL`): each
 * under its version, as `releaseAt` reads one, and `latest.json`, `{
 * "version" }`, naming the newest (scripts/publish-release.ts). An install,
 * an update or a removal reads it once, as it starts, and keeps the
 * release's own URL, so one published while it runs changes none of its steps.
 */
export async function latestRelease(
	base: string,
	fetcher: typeof fetch = fetch,
): Promise<{ version: string; url: string }> {
	const { version } = (await (
		await readAt(keyAt(base, "latest.json"), "latest.json", fetcher)
	).json()) as {
		version?: unknown;
	};
	if (typeof version !== "string" || !VERSION.test(version))
		throw new Error("The releases' latest.json names no version");
	return { version, url: keyAt(base, `${version}/`) };
}

/** What fills a release's placeholders, for one deployment. */
export type Fill = Readonly<Record<string, string>>;

/**
 * `metadata` with each `{{key}}` filled. Placeholders sit inside JSON
 * strings, so each value is written as JSON would write it there. One left
 * unfilled is an error: an upload must name nothing of the account it was
 * built from.
 */
export function filled<T>(metadata: T, fill: Fill): T {
	const text = JSON.stringify(metadata).replaceAll(/\{\{([^{}]+)\}\}/gu, (whole, key: string) => {
		const value = fill[key];
		if (value === undefined) throw new Error(`The release asks for ${whole}, which nothing fills`);
		return JSON.stringify(value).slice(1, -1);
	});
	return JSON.parse(text) as T;
}

/** The SQL of a table's pipeline: every column named, as `scripts/provision.ts` writes it. */
export const pipelineSql = (table: ReleaseTable, stream: string, sink: string) =>
	`INSERT INTO ${sink} SELECT ${table.fields.map((field) => field.name).join(", ")} FROM ${stream};`;
