import { createFileRoute, notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { COMPARISONS } from "../comparisons";

// A row's page, read on the server: the table and its checks never reach the browser.
const loadComparison = createServerFn({ method: "GET" })
	.validator((tool: string) => tool)
	.handler(({ data: tool }) => COMPARISONS.find((one) => one.slug === tool) ?? null);

// A page from a table, prerendered by the build (`pages` in vite.config.ts), out of search until
// its row says a person reviewed it.
export const Route = createFileRoute("/compare/$tool")({
	loader: async ({ params }) => {
		const page = await loadComparison({ data: params.tool });
		// oxlint-disable-next-line typescript/only-throw-error -- TanStack Router's own not-found, thrown as itself
		if (!page) throw notFound();
		return page;
	},
	head: ({ loaderData }) => ({
		meta: [
			{ title: loaderData?.row.headline },
			...(loaderData?.indexable ? [] : [{ name: "robots", content: "noindex" }]),
		],
	}),
	component: Comparison,
});

function Comparison() {
	const { row } = Route.useLoaderData();
	return (
		<main>
			<h1>{row.headline}</h1>
			<p>{row.summary}</p>
			<p>{row.verdict}</p>
		</main>
	);
}
