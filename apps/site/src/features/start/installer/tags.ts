/**
 * Cloudflare's resource tags (public beta, `/accounts/{id}/tags`) on what an
 * install makes that can carry them: its Workers, bucket, queue and
 * database. Pipelines, Containers, Workflows and tokens can't be tagged yet.
 * Each piece gets the install's id, the deployment's name and the release it
 * came from, so removing an install can check a piece is its own, and a
 * reinstall knows its kept data by name. Optional: where the person left the
 * tag scopes off, or the beta refuses, the install goes on untagged.
 *
 * As the beta keeps them, tags outlive their piece and can't be cleared once
 * it's gone, and a Worker's or bucket's are kept by its name: one made again
 * under that name has them. So uninstalling clears a piece's tags before it
 * deletes it, and a Worker's or bucket's tags from before it was made are
 * read as none.
 */

import { ApiError, type Rest } from "./rest.ts";

/** The tags an install puts on what it makes. */
export const TAG = {
	install: "plovent-install",
	deployment: "plovent-deployment",
	release: "plovent-release",
} as const;

/** A piece as the tags API names it. */
export interface Tagged {
	resource_type: "worker" | "r2_bucket" | "d1_database" | "queue";
	resource_id: string;
}

export const workerTagged = (script: string): Tagged => ({
	resource_type: "worker",
	resource_id: script,
});
export const bucketTagged = (bucket: string): Tagged => ({
	resource_type: "r2_bucket",
	resource_id: bucket,
});
export const databaseTagged = (uuid: string): Tagged => ({
	resource_type: "d1_database",
	resource_id: uuid,
});
export const queueTagged = (id: string): Tagged => ({ resource_type: "queue", resource_id: id });

/** How far the tags' clock may run behind the piece's: tagged the moment it's made. */
const SKEW_MS = 60_000;

/** When a Worker or bucket was made, or nothing where it isn't there. */
async function madeAt(api: Rest, { resource_type, resource_id }: Tagged) {
	if (resource_type === "r2_bucket")
		return (await api.find<{ creation_date?: string }>(`/r2/buckets/${resource_id}`))
			?.creation_date;
	return (await api.find<{ created_on?: string }>(`/workers/workers/${resource_id}`))?.created_on;
}

/** A piece's tags: none where it has none, isn't there, or has only those of one before it. */
export async function tagsOf(api: Rest, piece: Tagged): Promise<Record<string, string>> {
	const found = await api.get<{ tags?: Record<string, string>; tags_updated_at?: string }>(
		`/tags?${new URLSearchParams({ ...piece })}`,
	);
	const tags = found.tags ?? {};
	// Queues and databases are tagged by an id no other is given.
	const byName = piece.resource_type === "worker" || piece.resource_type === "r2_bucket";
	if (!byName || Object.keys(tags).length === 0) return tags;
	const made = await madeAt(api, piece);
	if (!made) return {};
	const tagged = Date.parse(found.tags_updated_at ?? "");
	return tagged + SKEW_MS >= Date.parse(made) ? tags : {};
}

/** Adds tags to a piece's own: setting them replaces them all, so those it has are kept. */
export async function addTags(api: Rest, piece: Tagged, tags: Record<string, string>) {
	const before = await tagsOf(api, piece);
	if (Object.entries(tags).every(([key, value]) => before[key] === value)) return;
	await api.put("/tags", { ...piece, tags: { ...before, ...tags } });
}

/**
 * Clears a piece's tags, before it's deleted. Where they can't be, it is
 * deleted anyway: only Cloudflare busy is worth waiting out.
 */
export async function clearTags(api: Rest, piece: Tagged) {
	try {
		await api.put("/tags", { ...piece, tags: {} });
	} catch (error) {
		if (error instanceof ApiError && error.status === 429) throw error;
	}
}

/** Whether the tags API is out of reach for this sign-in: the scope left off, or not offered. */
export const untaggable = (error: unknown) =>
	error instanceof ApiError && (error.status === 401 || error.status === 403);
