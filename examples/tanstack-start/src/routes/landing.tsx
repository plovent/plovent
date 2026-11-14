import { createFileRoute } from "@tanstack/react-router";
import { Hero } from "../hero";

// Prerendered by the build (`pages` in vite.config.ts), for no one: the hero's own props in the
// page, and each live variant of it rendered beside them as a fragment, which Plovent's Worker
// swaps in for a visitor shown it, writing the same props into the page's head to hydrate with.
export const Route = createFileRoute("/landing")({
	component: Landing,
});

function Landing() {
	return (
		<main>
			<h1>Plovent example: a prerendered page</h1>
			<Hero headline="Analytics on your own Cloudflare" cta="Start free" price="$9 a month" />
		</main>
	);
}
