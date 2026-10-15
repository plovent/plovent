import { DocsLayout } from "@fumadocs/base-ui/layouts/docs";
import {
	DocsBody,
	DocsDescription,
	DocsPage,
	DocsTitle,
} from "@fumadocs/base-ui/layouts/docs/page";
import { CSPProvider } from "@base-ui/react/csp-provider";
import { HomeLayout } from "@fumadocs/base-ui/layouts/home";
import { DefaultNotFound } from "@fumadocs/base-ui/layouts/home/not-found";
import { RootProvider } from "@fumadocs/base-ui/provider/tanstack";
import { createFileRoute, notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useFumadocsLoader } from "fumadocs-core/source/client";
import { type ReactNode, Suspense, use } from "react";

import { WeatherCredit } from "../../components/logo.tsx";
import { PrivacyLinks } from "../../components/privacy.tsx";
import { Stack } from "../../components/ui/box.tsx";
import docsCss from "../../features/docs/docs.css?url";
import { docs } from "../../features/docs/docs.ts";
import { baseOptions, mdxComponents } from "../../features/docs/layout.tsx";
import { source } from "../../features/docs/source.ts";

/** The page at these slugs, and the sidebar's tree; read on the server, where the source is. */
const loadPage = createServerFn({ method: "GET" })
	.validator((slugs: string[]) => slugs)
	.handler(async ({ data: slugs }) => {
		const page = source.getPage(slugs);
		if (!page) throw notFound();
		return {
			path: page.path,
			title: page.data.title,
			description: page.data.description,
			pageTree: await source.serializePageTree(source.getPageTree()),
		};
	});

export const Route = createFileRoute("/docs/$")({
	// The loader in a chunk of its own as well: it calls a server function, and
	// unsplit it would put the server-function runtime in every page's bundle.
	codeSplitGroupings: [["loader"], ["component"], ["notFoundComponent"]],
	loader: async ({ params }) => {
		const data = await loadPage({ data: params._splat?.split("/").filter(Boolean) ?? [] });
		// The page's body, fetched before the page renders, so it doesn't suspend.
		await docs.getPage(data.path)?.preload();
		return data;
	},
	head: ({ loaderData }) => ({
		meta: loaderData
			? [
					{ title: `${loaderData.title} · plovent docs` },
					...(loaderData.description
						? [{ name: "description", content: loaderData.description }]
						: []),
				]
			: [{ title: "Not found · plovent docs" }],
		links: [{ rel: "stylesheet", href: docsCss }],
	}),
	component: Page,
	notFoundComponent: () => (
		<Providers>
			<HomeLayout {...baseOptions()}>
				<DefaultNotFound />
			</HomeLayout>
		</Providers>
	),
});

/**
 * Fumadocs' context, with its theme off: styles/theme.css decides light or dark.
 * Base UI's inline <style> elements are off too, for the CSP; styles/base.css
 * carries what they held.
 */
function Providers({ children }: { children: ReactNode }) {
	return (
		<CSPProvider disableStyleElements>
			<RootProvider theme={{ enabled: false }}>{children}</RootProvider>
		</CSPProvider>
	);
}

function Page() {
	const { path, pageTree } = useFumadocsLoader(Route.useLoaderData());
	return (
		<Providers>
			<DocsLayout
				{...baseOptions()}
				tree={pageTree}
				sidebar={{
					footer: (
						<Stack gap="s">
							<PrivacyLinks />
							<WeatherCredit />
						</Stack>
					),
				}}
			>
				<Suspense>
					<Content path={path} />
				</Suspense>
			</DocsLayout>
		</Providers>
	);
}

function Content({ path }: { path: string }) {
	const page = docs.getPage(path);
	if (!page) throw new Error(`No docs page at ${path}`);
	const { toc } = use(page.load());
	const Body = page.body;
	return (
		<DocsPage toc={toc}>
			<DocsTitle>{page.title}</DocsTitle>
			<DocsDescription>{page.description}</DocsDescription>
			<DocsBody>
				<Body components={mdxComponents()} />
			</DocsBody>
		</DocsPage>
	);
}
