import { PloventProvider, PrivacyChoices, ploventContext } from "@plovent/vite/react";
import { createRootRoute, HeadContent, Link, Outlet, Scripts } from "@tanstack/react-router";

export const Route = createRootRoute({
	head: () => ({
		meta: [
			{ charSet: "utf-8" },
			{ name: "viewport", content: "width=device-width, initial-scale=1" },
			{ title: "Plovent example: TanStack Start" },
		],
	}),
	// The page's view: the experiments it shows as the server decided them for this request,
	// anyone's shown the same variants, dehydrated with the page.
	beforeLoad: ploventContext,
	component: Root,
	// The site's own 404: a landing page no one published, among others.
	notFoundComponent: () => (
		<main>
			<h1>Page not found</h1>
		</main>
	),
});

function Root() {
	const { plovent } = Route.useRouteContext();
	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body>
				<PloventProvider bootstrap={plovent}>
					<Outlet />
					<footer>
						{/* As easy to change the answer as to give it. */}
						<PrivacyChoices /> <Link to="/privacy">Privacy</Link>
					</footer>
				</PloventProvider>
				<Scripts />
			</body>
		</html>
	);
}
