import { defineDocs } from "fumadocs-mdx/macro";

/** The docs' pages: MDX in content/docs, compiled at build time, each body loaded when its page is. */
export const docs = defineDocs({
	dir: "content/docs",
	docs: { async: true },
});
