import { createRouter } from "@tanstack/react-router";
import { getGlobalStartContext } from "@tanstack/react-start";

import { routeTree } from "./routeTree.gen.ts";

export const getRouter = () => {
	// The nonce start.ts made for this request; on the client there is none.
	const nonce = (getGlobalStartContext() as { nonce?: string } | undefined)?.nonce;
	return createRouter({
		routeTree,
		scrollRestoration: true,
		defaultPreload: "intent",
		...(nonce ? { ssr: { nonce } } : {}),
	});
};

declare module "@tanstack/react-router" {
	interface Register {
		router: ReturnType<typeof getRouter>;
	}
}
