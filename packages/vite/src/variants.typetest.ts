/**
 * Types only: a flag's key is a string literal where it is read. Before
 * `plovent types` writes the project's flags, any literal is a key; a
 * `string`, a template and a union of keys are refused, as the type checker
 * sees them. (With the project's flags, `flag-types.test.ts` checks a site.)
 */

import { Experiment, useVariant } from "./react.ts";
import { getVariant, type PloventSnapshot, type VariantResult } from "./variants.ts";

declare const snapshot: PloventSnapshot;
declare const key: string;
declare const either: "hero-test" | "pricing-test";
declare const suffix: string;

export function Reads() {
	const hero: VariantResult = useVariant("hero-test");
	getVariant(snapshot, "hero-test");
	getVariant({ context: { plovent: snapshot } }, `pricing-test`);
	// @ts-expect-error a string is no literal
	useVariant(key);
	// @ts-expect-error nor a union of keys
	useVariant(either);
	// @ts-expect-error nor a template
	getVariant(snapshot, `hero-${suffix}`);
	return [
		hero,
		// As JSX infers a generic component's props: `<Experiment flag="hero-test" …>`.
		Experiment({ flag: "hero-test", variants: { control: "a", bold: "b" } }),
		// @ts-expect-error a string is no literal in a component's flag either
		Experiment({ flag: key, variants: {} }),
	];
}
