/*
 * The client in React: `PloventProvider` gives it to the app's components,
 * `usePlovent()` takes it. In an app routed by Expo Router, the provider
 * also captures each screen the app shows, as `$screen` named by its path
 * (`usePathname()`, route groups left out), as PostHog's Expo Router
 * guide has the app do by hand; `screens={false}` leaves that to the app.
 */

import { createContext, type ReactNode, useContext, useEffect, useRef } from "react";
import type { Plovent } from "./client.ts";

declare const require: (id: string) => unknown;

interface ExpoRouterLike {
	usePathname(): string;
}

// Written in the `try` itself, so Metro bundles Expo Router where the app has it.
let expoRouter: ExpoRouterLike | undefined;
try {
	expoRouter = require("expo-router") as ExpoRouterLike;
} catch {
	// Not routed by Expo Router: screens are the app's to capture, with `screen()`.
}

const PloventContext = createContext<Plovent | undefined>(undefined);

/** Captures a screen each time `pathname` changes. */
export function useScreen(client: Plovent, pathname: string | undefined): void {
	const last = useRef<string | undefined>(undefined);
	useEffect(() => {
		if (!pathname || pathname === last.current) return;
		last.current = pathname;
		client.screen(pathname);
	}, [client, pathname]);
}

function ExpoRouterScreens({ client, router }: { client: Plovent; router: ExpoRouterLike }) {
	useScreen(client, router.usePathname());
	return null;
}

export interface PloventProviderProps {
	client: Plovent;
	/** Whether to capture Expo Router's screens: true unless false. */
	screens?: boolean;
	children?: ReactNode;
	/** For tests: Expo Router, as the app has it. */
	router?: ExpoRouterLike | undefined;
}

export function PloventProvider({
	client,
	screens = true,
	children,
	router,
}: PloventProviderProps) {
	const routing = router ?? expoRouter;
	return (
		<PloventContext.Provider value={client}>
			{screens && routing?.usePathname ? (
				<ExpoRouterScreens client={client} router={routing} />
			) : null}
			{children}
		</PloventContext.Provider>
	);
}

/** The client `PloventProvider` gives. */
export function usePlovent(): Plovent {
	const client = useContext(PloventContext);
	if (!client) throw new Error("usePlovent() is used outside a <PloventProvider>.");
	return client;
}
