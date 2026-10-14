import inter from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url";
import interTight from "@fontsource-variable/inter-tight/files/inter-tight-latin-wght-normal.woff2?url";
import { createRootRoute, HeadContent, Scripts } from "@tanstack/react-router";
import type { ReactNode } from "react";

import appCss from "../styles/app.css?url";

const DESCRIPTION =
	"Product analytics that lands in your own Cloudflare account: PostHog's SDKs send here, events become Iceberg tables in your R2.";

export const Route = createRootRoute({
	head: () => ({
		meta: [
			{ charSet: "utf-8" },
			{ name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
			{ name: "color-scheme", content: "light dark" },
			{ title: "plovent: product analytics in your own Cloudflare account" },
			{ name: "description", content: DESCRIPTION },
			{ property: "og:title", content: "plovent" },
			{ property: "og:description", content: DESCRIPTION },
		],
		links: [
			// The faces the hero sets above the fold, before the stylesheet asks for them.
			{
				rel: "preload",
				href: interTight,
				as: "font",
				type: "font/woff2",
				crossOrigin: "anonymous",
			},
			{ rel: "preload", href: inter, as: "font", type: "font/woff2", crossOrigin: "anonymous" },
			{ rel: "stylesheet", href: appCss },
			// The orb: the wordmark's o in the nav above the fold, and the tab's icon.
			{ rel: "preload", href: "/mark.svg", as: "image", type: "image/svg+xml" },
			{ rel: "icon", href: "/mark.svg", type: "image/svg+xml" },
		],
	}),
	shellComponent: Document,
});

function Document({ children }: { children: ReactNode }) {
	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body>
				{children}
				<Scripts />
			</body>
		</html>
	);
}
