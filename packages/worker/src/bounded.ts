/**
 * A request's body read no further than a limit, for the paths anyone may
 * post to (the beacon, a form, the site's MCP endpoint): what an isolate
 * holds of a body is the limit, never what a sender chose to send.
 */

/**
 * A request's body, read no further than `max` bytes: undefined for one
 * longer, whatever its `Content-Length` says or does not say. One that says
 * it is longer is refused unread; one that does not is read to the limit
 * and cut off there. Empty for a request with no body.
 */
export async function boundedBytes(request: Request, max: number): Promise<Uint8Array | undefined> {
	const declared = Number(request.headers.get("content-length") ?? Number.NaN);
	if (declared > max) return undefined;
	if (!request.body) return new Uint8Array();
	const reader = request.body.getReader();
	const chunks: Uint8Array[] = [];
	let length = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		length += value.byteLength;
		if (length > max) {
			await reader.cancel().catch(() => undefined);
			return undefined;
		}
		chunks.push(value);
	}
	const bytes = new Uint8Array(length);
	let at = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, at);
		at += chunk.byteLength;
	}
	return bytes;
}

/** The same, as text (UTF-8, as `Request.text()` reads it). */
export async function boundedText(request: Request, max: number): Promise<string | undefined> {
	const bytes = await boundedBytes(request, max);
	return bytes === undefined ? undefined : new TextDecoder().decode(bytes);
}
