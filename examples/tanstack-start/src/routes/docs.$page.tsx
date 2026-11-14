import { createFileRoute } from "@tanstack/react-router";

// A page within the parent layout, its hero above it.
export const Route = createFileRoute("/docs/$page")({
	component: () => <h1>Plovent example: {Route.useParams().page}</h1>,
});
