/**
 * Sending a request's rows to a stream in parts: a request to a Pipelines
 * stream carries at most 5 MB, and an OpenTelemetry export may carry 10 MiB.
 */

export type Stream<T> = { send(records: T[]): Promise<void> };

/** The most a send carries, in bytes of JSON: well inside the stream's 5 MB. */
const BYTES_PER_SEND = 4_000_000;

/** Records in sends of at most `BYTES_PER_SEND`, by the size each is said to be. */
export async function sendChunked<T>(
	stream: Stream<T>,
	records: Iterable<T>,
	size: (record: T) => number,
): Promise<void> {
	let chunk: T[] = [];
	let bytes = 0;
	for (const record of records) {
		const one = size(record);
		if (chunk.length > 0 && bytes + one > BYTES_PER_SEND) {
			await stream.send(chunk);
			chunk = [];
			bytes = 0;
		}
		chunk.push(record);
		bytes += one;
	}
	if (chunk.length > 0) await stream.send(chunk);
}
