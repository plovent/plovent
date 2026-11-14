import { createFileRoute, Outlet } from "@tanstack/react-router";
import { Hero } from "../hero";

// A parent layout: its hero on each page below it (`/docs/intro`), which Plovent's route map reads
// from its route, `/docs`, as every page under it.
export const Route = createFileRoute("/docs")({
	component: Docs,
});

function Docs() {
	return (
		<main>
			<Hero headline="Analytics on your own Cloudflare" cta="Start free" price="$9 a month" />
			<Outlet />
		</main>
	);
}
