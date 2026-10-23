import { PrivacyChoices } from "@plovent/vite/react";
import { createRootRoute, HeadContent, Link, Outlet, Scripts } from "@tanstack/react-router";

export const Route = createRootRoute({
	head: () => ({
		meta: [
			{ charSet: "utf-8" },
			{ name: "viewport", content: "width=device-width, initial-scale=1" },
			{ title: "Plovent example: TanStack Start" },
		],
	}),
	component: Root,
});

function Root() {
	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body>
				<Outlet />
				<footer>
					{/* As easy to change the answer as to give it. */}
					<PrivacyChoices /> <Link to="/privacy">Privacy</Link>
				</footer>
				<Scripts />
			</body>
		</html>
	);
}
