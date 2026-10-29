import "./styles/app.css";

import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRouter, RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { ApiError } from "./lib/api.ts";
import { routeTree } from "./routeTree.gen.ts";

const queryClient = new QueryClient({
	defaultOptions: {
		queries: {
			// Busy or throttled is asked again; a refusal says why at once.
			retry: (failures, error) => error instanceof ApiError && error.passing && failures < 3,
			refetchOnWindowFocus: false,
		},
	},
});

const router = createRouter({
	routeTree,
	basepath: import.meta.env.BASE_URL,
	context: { queryClient },
	defaultPreload: "intent",
	scrollRestoration: true,
});

declare module "@tanstack/react-router" {
	interface Register {
		router: typeof router;
	}
}

createRoot(document.getElementById("app") ?? document.body).render(
	<StrictMode>
		<QueryClientProvider client={queryClient}>
			<RouterProvider router={router} />
		</QueryClientProvider>
	</StrictMode>,
);
