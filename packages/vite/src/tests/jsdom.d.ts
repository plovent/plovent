/** jsdom, as far as the tests use it: it ships no types of its own, and the package's tsconfig has no DOM. */
declare module "jsdom" {
	export class JSDOM {
		constructor(html?: string, options?: { url?: string; pretendToBeVisual?: boolean });
		readonly window: Record<string, unknown> & { readonly document: unknown };
	}
}
