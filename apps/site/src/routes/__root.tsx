import inter from "@fontsource-variable/inter/files/inter-latin-wght-normal.woff2?url";
import interTight from "@fontsource-variable/inter-tight/files/inter-tight-latin-wght-normal.woff2?url";
import { createRootRoute, HeadContent, Scripts } from "@tanstack/react-router";
import type { ReactNode } from "react";

import { Failed, NotFound } from "../components/not-found.tsx";
import { Feedback } from "../features/landing/components/feedback.tsx";
import { THEME_BOOT } from "../lib/theme.ts";
import appCss from "../styles/app.css?url";

const DESCRIPTION =
	"Who visits, what they do, what broke and whether the last change worked, kept in your own Cloudflare account where you and your agent can act on it.";

export const Route = createRootRoute({
	head: () => ({
		meta: [
			{ charSet: "utf-8" },
			{ name: "viewport", content: "width=device-width, initial-scale=1, viewport-fit=cover" },
			{ name: "color-scheme", content: "light dark" },
			{ title: "Plovent: growth, analytics, and self-improving Cloudflare sites" },
			{ name: "description", content: DESCRIPTION },
			{ property: "og:title", content: "Plovent" },
			{ property: "og:description", content: DESCRIPTION },
			{ property: "og:type", content: "website" },
			{ property: "og:site_name", content: "Plovent" },
			// The wordmark and one line, 1200 by 630 (`pnpm og`); absolute, as unfurlers ask.
			{ property: "og:image", content: "https://plovent.com/og.png" },
			{ property: "og:image:width", content: "1200" },
			{ property: "og:image:height", content: "630" },
			{ name: "twitter:card", content: "summary_large_image" },
		],
		// A theme the visitor chose, put on the root before anything is drawn (lib/theme.ts).
		scripts: [{ children: THEME_BOOT }],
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
			{ rel: "preload", href: "/mark.png", as: "image", type: "image/png" },
			{ rel: "icon", href: "/mark.png", type: "image/png" },
		],
	}),
	shellComponent: Document,
	notFoundComponent: NotFound,
	errorComponent: Failed,
});

function Document({ children }: { children: ReactNode }) {
	return (
		// The head's script may have put the visitor's theme on the root before React looks.
		<html lang="en" suppressHydrationWarning>
			<head>
				<HeadContent />
			</head>
			<body>
				{children}
				<Feedback />
				<Scripts />
			</body>
		</html>
	);
}
