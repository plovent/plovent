/**
 * Empties an R2 bucket so it can be deleted.
 *
 * R2 refuses to delete a bucket that holds anything, and wrangler cannot list
 * a bucket's objects, let alone delete them in bulk: `r2 object delete` takes
 * one key you already know. The R2 REST API can do both, with a Cloudflare API
 * token that may write R2. `infra/teardown.sh` runs this before deleting the
 * bucket; it prints counts, never the token.
 *
 *   CLOUDFLARE_API_TOKEN=... node --experimental-strip-types scripts/empty-bucket.ts <account> <bucket>
 *
 * The token is read from `CLOUDFLARE_API_TOKEN`, as wrangler reads it.
 */

const [account, bucket] = process.argv.slice(2);
const token = process.env.CLOUDFLARE_API_TOKEN;
if (!account || !bucket || !token) {
	console.error("usage: CLOUDFLARE_API_TOKEN=... empty-bucket.ts <account> <bucket>");
	process.exit(2);
}

const base = `https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${bucket}/objects`;
const headers = { authorization: `Bearer ${token}` };

interface Page {
	success: boolean;
	errors?: Array<{ message?: string }>;
	result?: Array<{ key: string }>;
	result_info?: { cursor?: string; is_truncated?: boolean };
}

async function list(): Promise<string[]> {
	const keys: string[] = [];
	let cursor = "";
	do {
		const url = `${base}?per_page=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
		const page = (await (await fetch(url, { headers })).json()) as Page;
		if (!page.success)
			throw new Error(`listing ${bucket}: ${page.errors?.map((e) => e.message).join("; ")}`);
		for (const object of page.result ?? []) keys.push(object.key);
		cursor = page.result_info?.is_truncated ? (page.result_info.cursor ?? "") : "";
	} while (cursor);
	return keys;
}

async function remove(key: string): Promise<void> {
	const response = await fetch(`${base}/${encodeURIComponent(key)}`, { method: "DELETE", headers });
	if (!response.ok && response.status !== 404) {
		throw new Error(`deleting an object from ${bucket}: HTTP ${response.status}`);
	}
}

// Nothing writes to the bucket by now, so one pass should do; a second
// listing says whether it did rather than assuming it.
let deleted = 0;
for (let pass = 0; pass < 3; pass++) {
	const keys = await list();
	if (keys.length === 0) break;
	for (let i = 0; i < keys.length; i += 16) {
		await Promise.all(keys.slice(i, i + 16).map(remove));
	}
	deleted += keys.length;
}
const left = (await list()).length;
console.log(`    ${deleted} objects deleted from ${bucket}; ${left} left`);
process.exit(left === 0 ? 0 : 1);
