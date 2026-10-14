/**
 * The middleware's file, beside the integration's own and with its extension:
 * `middleware.ts` where the integration runs from the repository's source,
 * `middleware.js` where it runs from a built package. Astro loads it by file,
 * which resolves wherever the site has this package.
 */
export function middlewareFile(own: string): URL {
	const { pathname } = new URL(own);
	return new URL(`./middleware${pathname.slice(pathname.lastIndexOf("."))}`, own);
}
