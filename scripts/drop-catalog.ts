/**
 * Drops every table and namespace in a bucket's R2 Data Catalog.
 *
 * Disabling a catalog does not forget it. Measured 2026-09-25: a bucket was
 * deleted with its catalog disabled, a bucket of the same name was made and
 * its catalog enabled, and the old `plovent` namespace came back with
 * all five tables, pointing at files that no longer existed. Pipelines then
 * refused to create a sink: "writing to existing Catalog tables is not yet
 * supported". So `infra/teardown.sh` drops the tables through the Iceberg
 * REST catalog first, while the catalog is still enabled.
 *
 *   CATALOG_TOKEN=... node --experimental-strip-types scripts/drop-catalog.ts <account> <bucket> \
 *     [--confirmed <bucket>] [--bound]
 *
 * The token is an R2 Data Catalog token that can write. It prints what it
 * dropped, never the token.
 *
 * It drops nothing on a guess, as `infra/teardown.sh` does not: it refuses a
 * bucket a Worker config in this repository binds unless `--bound` says it is
 * that deployment's on purpose, and drops only once the bucket's name is
 * typed, or `--confirmed <bucket>` says it was, as the teardown, having
 * asked, says (`confirmBucket` in scripts/empty-bucket.ts).
 *
 * R2's catalog drops a table but leaves its files, whatever `purgeRequested`
 * says: measured on 2026-09-25, a dropped table's data file, manifests and
 * metadata were all still in the bucket. The teardown empties the bucket next,
 * so nothing is left; anything else that drops a table has to delete its files
 * itself.
 */

import { confirmAtTerminal } from "./empty-bucket.ts";

const [account, bucket] = process.argv.slice(2);
const token = process.env.CATALOG_TOKEN;
if (!account || !bucket || !token) {
	console.error(
		"usage: CATALOG_TOKEN=... drop-catalog.ts <account> <bucket> [--confirmed <bucket>] [--bound]",
	);
	process.exit(2);
}
if (!(await confirmAtTerminal("drop every table and namespace in the catalog of", account, bucket)))
	process.exit(1);

const endpoint = `https://catalog.cloudflarestorage.com/${account}/${bucket}`;
const headers = { authorization: `Bearer ${token}` };

async function call(method: string, path: string): Promise<{ status: number; body: unknown }> {
	const response = await fetch(`${endpoint}${path}`, { method, headers });
	const text = await response.text();
	let body: unknown = null;
	try {
		body = text ? JSON.parse(text) : null;
	} catch {
		body = text;
	}
	return { status: response.status, body };
}

const config = await call("GET", `/v1/config?warehouse=${account}_${bucket}`);
if (config.status !== 200) {
	console.log(`    no catalog to drop from (HTTP ${config.status})`);
	process.exit(0);
}
const settings = config.body as { overrides?: { prefix?: string }; defaults?: { prefix?: string } };
const prefix = settings.overrides?.prefix ?? settings.defaults?.prefix;
const root = prefix ? `/v1/${prefix}` : "/v1";

const listed = await call("GET", `${root}/namespaces`);
const namespaces = ((listed.body as { namespaces?: string[][] })?.namespaces ?? []).map((parts) =>
	parts.join("\u001f"),
);
let dropped = 0;
for (const namespace of namespaces) {
	const ns = encodeURIComponent(namespace);
	const tables = await call("GET", `${root}/namespaces/${ns}/tables`);
	for (const { name } of (tables.body as { identifiers?: Array<{ name: string }> })?.identifiers ??
		[]) {
		// Purge asks the catalog to delete the files too; they may be gone
		// already, in which case dropping the table is all there is to do.
		let gone = await call(
			"DELETE",
			`${root}/namespaces/${ns}/tables/${encodeURIComponent(name)}?purgeRequested=true`,
		);
		if (gone.status >= 300)
			gone = await call("DELETE", `${root}/namespaces/${ns}/tables/${encodeURIComponent(name)}`);
		if (gone.status >= 300) throw new Error(`dropping ${namespace}.${name}: HTTP ${gone.status}`);
		dropped++;
	}
	const namespaceGone = await call("DELETE", `${root}/namespaces/${ns}`);
	if (namespaceGone.status >= 300)
		throw new Error(`dropping namespace ${namespace}: HTTP ${namespaceGone.status}`);
}
const left = await call("GET", `${root}/namespaces`);
const remaining = (left.body as { namespaces?: string[][] })?.namespaces?.length ?? 0;
console.log(
	`    ${dropped} tables in ${namespaces.length} namespaces dropped; ${remaining} namespaces left`,
);
process.exit(remaining === 0 ? 0 : 1);
