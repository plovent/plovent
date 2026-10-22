import { defineDocs } from "fumadocs-mdx/macro";

/**
 * The docs' pages: MDX in content/docs, compiled at build time, each body
 * loaded when its page is. Each keeps its Markdown too, for /llms-full.txt.
 */
export const docs = defineDocs({
	dir: "content/docs",
	docs: { async: true, postprocess: { includeProcessedMarkdown: true } },
});
