/**
 * A slot variant's images (API.md §5.52, B5), kept in the deployment's R2
 * bucket under `assets/<project>/<sha256>.<ext>`: its bytes with their
 * content type, and what the API reads of it (`AssetRecord`: its size, alt
 * text and provenance) as the object's custom metadata, one JSON field, so
 * a proposal checks an image with a `head` and never reads its bytes.
 */

import type { AssetRecord, AssetStore } from "@plovent/api";

/** The custom metadata field the record is kept in. */
const RECORD = "plovent";

const recordOf = (object: R2Object): AssetRecord | null => {
	const raw = object.customMetadata?.[RECORD];
	if (!raw) return null;
	try {
		return JSON.parse(raw) as AssetRecord;
	} catch {
		return null;
	}
};

/** The bucket as the API keeps images in it: written once, never replaced. */
export function bucketAssets(bucket: R2Bucket): AssetStore {
	return {
		async put(key, bytes, record) {
			if (await bucket.head(key)) return;
			await bucket.put(key, bytes, {
				httpMetadata: {
					contentType: record.type,
					cacheControl: "public, max-age=31536000, immutable",
				},
				customMetadata: { [RECORD]: JSON.stringify(record) },
				sha256: record.sha256,
			});
		},
		async head(key) {
			const object = await bucket.head(key);
			return object ? recordOf(object) : null;
		},
		async get(key) {
			const object = await bucket.get(key);
			const record = object ? recordOf(object) : null;
			return object && record ? { body: object.body, record } : null;
		},
	};
}
