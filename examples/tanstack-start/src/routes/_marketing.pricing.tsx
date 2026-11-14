import { createFileRoute } from "@tanstack/react-router";

// A page within the pathless layout, at `/pricing`: the layout's hero is on it.
export const Route = createFileRoute("/_marketing/pricing")({
	component: () => <h1>Plovent example: pricing</h1>,
});
