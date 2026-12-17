/*
 * The client in React: `PloventProvider` gives it to the app's components,
 * `usePlovent()` takes it, and `useFeatureFlag(key)`,
 * `useFeatureFlagEnabled(key)` and `useFeatureFlagPayload(key)` read a flag
 * and render again when the flags change, as posthog-react-native's hooks do,
 * and `useConsent()` reads the person's consent, to ask them where the app
 * must (`ask`), and renders again when it changes. In an app routed by Expo Router, the provider
 * also captures each screen the app shows, as `$screen` named by its path
 * (`usePathname()`, route groups left out), as PostHog's Expo Router
 * guide has the app do by hand; `screens={false}` leaves that to the app.
 */

import { createContext, type ReactNode, useContext, useEffect, useRef, useState } from "react";
import type { PloventConsent } from "./consent.ts";
import type { FlagValue, JsonType, Plovent } from "./types.ts";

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
	/**
	 * Whether to capture Expo Router's screens: true unless false. On the web,
	 * where the client captures the pages it is shown itself, never.
	 */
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
			{screens && !client.capturesPages && routing?.usePathname ? (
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

/** A read of one flag, made again when the flags load or change. */
function useFlagRead<T>(key: string, read: (client: Plovent, key: string) => T): T {
	const client = usePlovent();
	const [value, setValue] = useState<T>(() => read(client, key));
	useEffect(() => {
		setValue(() => read(client, key));
		return client.onFeatureFlags(() => setValue(() => read(client, key)));
	}, [client, key, read]);
	return value;
}

const readValue = (client: Plovent, key: string) => client.getFeatureFlag(key);
const readEnabled = (client: Plovent, key: string) => client.isFeatureEnabled(key);
const readPayload = (client: Plovent, key: string) => client.getFeatureFlagPayload(key);

/** A flag's value, its exposure reported; undefined until the flags load. */
export function useFeatureFlag(key: string): FlagValue | undefined {
	return useFlagRead(key, readValue);
}

/** Whether a flag is on, its exposure reported; undefined until the flags load. */
export function useFeatureFlagEnabled(key: string): boolean | undefined {
	return useFlagRead(key, readEnabled);
}

/** A flag's payload. */
export function useFeatureFlagPayload(key: string): JsonType | undefined {
	return useFlagRead(key, readPayload);
}

/** The person's consent, made again when it changes: `ask` says when to ask them. */
export function useConsent(): PloventConsent {
	const client = usePlovent();
	const [consent, setConsent] = useState(() => client.getConsent());
	useEffect(() => {
		let live = true;
		setConsent(client.getConsent());
		void client.ready().then(() => {
			if (live) setConsent(client.getConsent());
		});
		const stop = client.onConsent(setConsent);
		return () => {
			live = false;
			stop();
		};
	}, [client]);
	return consent;
}
