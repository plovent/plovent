import { createRouter } from "@tanstack/react-router";
import { getGlobalStartContext } from "@tanstack/react-start";

import { routeTree } from "./routeTree.gen.ts";

/**
 * The nonce start.ts made for this request. There is none on the client, nor
 * where Start makes a router only to resolve a server function's redirect,
 * outside the request's context.
 */
function nonceOf() {
	try {
		return (getGlobalStartContext() as { nonce?: string } | undefined)?.nonce;
	} catch {
		return undefined;
	}
}

export const getRouter = () => {
	const nonce = nonceOf();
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
