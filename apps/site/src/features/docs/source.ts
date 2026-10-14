import { loader } from "fumadocs-core/source";

import { docs } from "./docs.ts";

/**
 * The docs as Fumadocs reads them: pages by URL, and the sidebar's tree. Only
 * the server needs it, for the page loader and search; a browser that imports
 * it downloads Fumadocs' loader and react-dom/server with it.
 */
export const source = loader({
	source: docs.toFumadocsSource(),
	baseUrl: "/docs",
});
