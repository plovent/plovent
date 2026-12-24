import { LandingSections } from "@plovent/vite/react";
import { type LandingContent, landingHead } from "@plovent/vite/pages";
import { landingPage } from "@plovent/vite/tanstack-start";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { getRequest, setResponseHeaders, setResponseStatus } from "@tanstack/react-start/server";
import { SECTION_DEFAULTS, SECTIONS } from "../sections";

/**
 * The one landing route a marketer's pages are served from, with no merge
 * (the `building-landing-pages` skill): the slug's page as the deployment
 * holds it, rendered on demand with the sections above. Never prerendered:
 * a page made tomorrow has a slug no build knew.
 */
const loadPage = createServerFn({ method: "GET" })
	.validator((slug: string) => slug)
	.handler(async ({ data: slug }) => {
		const request = getRequest();
		const page = await landingPage(request, slug);
		// Out of search unless a person marked it indexable; a preview kept by no cache.
		setResponseHeaders(new Headers(page.headers));
		if (!page.found) {
			if (page.status === 503) setResponseStatus(503);
			return { found: false as const, status: page.status };
		}
		return {
			found: true as const,
			// JSON the deployment checked against its hash: what a server function hands the page.
			content: page.content as LandingContent,
			indexable: page.indexable,
			preview: page.preview,
			origin: new URL(request.url).origin,
		};
	});

export const Route = createFileRoute("/lp/$slug")({
	loader: async ({ params }) => {
		const page = await loadPage({ data: params.slug });
		// No page at the slug: the site's own 404.
		// oxlint-disable-next-line typescript/only-throw-error -- TanStack Router's own not-found, thrown as itself
		if (!page.found && page.status === 404) throw notFound();
		return page;
	},
	head: ({ loaderData, params }) => {
		if (!loaderData?.found) return { meta: [{ name: "robots", content: "noindex" }] };
		const head = landingHead(loaderData, `${loaderData.origin}/lp/${params.slug}`);
		return {
			meta: [
				{ title: head.title },
				...(head.description ? [{ name: "description", content: head.description }] : []),
				...(head.robots ? [{ name: "robots", content: head.robots }] : []),
			],
			links: [{ rel: "canonical", href: head.canonical }],
		};
	},
	component: Landing,
});

function Landing() {
	const page = Route.useLoaderData();
	if (!page.found) return <main>This page is unavailable for a moment. Try again shortly.</main>;
	return (
		<main>
			<LandingSections
				content={page.content}
				sections={SECTIONS}
				defaults={SECTION_DEFAULTS}
				preview={page.preview}
			/>
		</main>
	);
}
