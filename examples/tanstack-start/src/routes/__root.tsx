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
	// The visitor's flags as the server evaluated them for this request, dehydrated with the page.
	beforeLoad: ploventContext,
	component: Root,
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
