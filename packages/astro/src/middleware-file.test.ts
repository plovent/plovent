/** The middleware's file, from source and from a built package. */

import { describe, expect, it } from "vitest";
import { middlewareFile } from "./middleware-file.ts";

describe("the middleware's file", () => {
	it("is the source's beside the source", () => {
		expect(middlewareFile("file:///repo/packages/astro/src/index.ts").href).toBe(
			"file:///repo/packages/astro/src/middleware.ts",
		);
	});

	it("is the built file beside the built integration", () => {
		expect(middlewareFile("file:///site/node_modules/@plovent/astro/dist/index.js").href).toBe(
			"file:///site/node_modules/@plovent/astro/dist/middleware.js",
		);
	});
});
