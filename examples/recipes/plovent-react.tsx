"use client";

// plovent-react.tsx: the page's bootstrap to React components, for Next.js and React Router, beside
// plovent.ts and plovent.client.ts. The server renders with the bootstrap it decided, and the browser
// hydrates with the same one, so a variant reads the same on both and nothing mismatches.

import { createContext, type ReactNode, use, useEffect } from "react";
import { type FlagsBootstrap, variantOf } from "./plovent";
import { reportShown, startPlovent } from "./plovent.client";

const Bootstrap = createContext<FlagsBootstrap | undefined>(undefined);

/** Around the app: the bootstrap for its components, and the browser client started from it. */
export function PloventProvider({
	bootstrap,
	children,
}: {
	bootstrap: FlagsBootstrap | undefined | null;
	children: ReactNode;
}) {
	useEffect(() => {
		void startPlovent(bootstrap);
	}, [bootstrap]);
	return <Bootstrap value={bootstrap ?? undefined}>{children}</Bootstrap>;
}

/** A flag's variant as the server rendered it; undefined, the control, where it decided none. Reports nothing. */
export function useVariant(key: string): string | boolean | undefined {
	return variantOf(use(Bootstrap), key);
}

/**
 * An experiment's branch for the visitor, by variant key (`"true"` and `"false"` for an on/off
 * flag): the control's where the server decided nothing for them, and its exposure reported once it
 * is on screen, after hydration, where it did.
 */
export function Experiment({
	flag,
	variants,
}: {
	flag: string;
	variants: { control?: ReactNode; [variant: string]: ReactNode };
}) {
	const bootstrap = use(Bootstrap);
	const variant = variantOf(bootstrap, flag);
	// A variant with no branch here shows the control, and is no exposure of the variant.
	const shown = variant !== undefined && String(variant) in variants;
	useEffect(() => {
		if (shown) void reportShown(bootstrap, flag);
	}, [bootstrap, flag, shown]);
	return (shown ? variants[String(variant)] : variants.control) ?? null;
}
