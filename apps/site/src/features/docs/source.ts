import type * as PageTree from "fumadocs-core/page-tree";
import { loader } from "fumadocs-core/source";

import { docs } from "./docs.ts";
import { docsIcon } from "./icons.tsx";
import type { LlmsPage } from "./llms.ts";

/**
 * The docs as Fumadocs reads them: pages by URL, and the sidebar's tree, each
 * page and folder with the icon it names (icons.tsx). Only the server needs
 * it, for the page loader and search; a browser that imports it downloads
 * Fumadocs' loader and react-dom/server with it.
 */
export const source = loader({
	source: docs.toFumadocsSource(),
	baseUrl: "/docs",
	icon: docsIcon,
});

/** Every docs page with its Markdown, in the sidebar's order, for /llms.txt and /llms-full.txt. */
export async function llmsPages(): Promise<LlmsPage[]> {
	const order = new Map<string, number>();
	const visit = (nodes: readonly PageTree.Node[]) => {
		for (const node of nodes) {
			if (node.type === "page") order.set(node.url, order.size);
			else if (node.type === "folder") visit(node.children);
		}
	};
	visit(source.getPageTree().children);
	const pages = source
		.getPages()
		.sort((a, b) => (order.get(a.url) ?? order.size) - (order.get(b.url) ?? order.size));
	return Promise.all(
		pages.map(async (page) => ({
			url: page.url,
			title: page.data.title,
			description: page.data.description,
			markdown: await page.data.getText("processed"),
		})),
	);
}
