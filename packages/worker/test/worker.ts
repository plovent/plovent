/** The test Worker: a site's own handler, wrapped by `@plovent/worker`'s `handle`. */

import { handle } from "../src/index.ts";

export default {
	fetch: (request: Request) =>
		handle(
			request,
			() =>
				new Response(
					"<!doctype html><html><head><title>Site</title></head><body>Hi</body></html>",
					{
						headers: { "content-type": "text/html; charset=utf-8" },
					},
				),
			{ projectToken: "phc_worker_test" },
		),
} satisfies ExportedHandler;
