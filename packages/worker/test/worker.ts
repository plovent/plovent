/** The test Worker: a site's own handler, wrapped by `@plovent/worker`'s `handle`. */

import { handle } from "../src/index.ts";

const PAGE = "<!doctype html><html><head><title>Site</title></head><body>Hi</body></html>";

/**
 * The page compressed ahead of time and served as it is, as a site serves
 * what it keeps compressed: `encodeBody: "manual"`, which tells workerd the
 * body is already what `Content-Encoding` says.
 */
async function precompressed(): Promise<Response> {
	const gzipped = await new Response(
		new Blob([PAGE]).stream().pipeThrough(new CompressionStream("gzip")),
	).arrayBuffer();
	return new Response(gzipped, {
		headers: { "content-type": "text/html; charset=utf-8", "content-encoding": "gzip" },
		encodeBody: "manual",
	});
}

export default {
	fetch: (request: Request) =>
		handle(
			request,
			() =>
				new URL(request.url).pathname === "/precompressed"
					? precompressed()
					: new Response(PAGE, { headers: { "content-type": "text/html; charset=utf-8" } }),
			{ projectToken: "phc_worker_test" },
		),
} satisfies ExportedHandler;
