import { createFileRoute, Outlet } from "@tanstack/react-router";
import { Hero } from "../hero";

// A pathless layout: no part of its pages' paths (`/pricing`, not `/_marketing/pricing`), its hero
// on every one of them. Plovent's route map reads its id, `/_marketing`, as each page within it.
export const Route = createFileRoute("/_marketing")({
	component: Marketing,
});

function Marketing() {
	return (
		<main>
			<Hero headline="Analytics on your own Cloudflare" cta="Start free" price="$9 a month" />
			<Outlet />
		</main>
	);
}
