/*
 * A router's routes carried in the site's own links (API.md §5.62, a
 * router's `cookieless: "links"`): one query parameter, `plv_rt`, in the
 * page address and the site's own links. It lives there alone: nothing the
 * deployment keeps of an address keeps it, as the privacy notice says.
 */

/** `plv_rt` and its value where a query carries it, in an address or in text that holds addresses. */
const ROUTE_IN_QUERY = /([?&])plv_rt=[^&#"'\s\\;<>]*(&)?/gu;

/**
 * Text without the `plv_rt` of any address in it, the rest byte for byte:
 * an address, an element chain's `href`s. Anything that is no text, and
 * text that carries none, as it was.
 */
export function withoutRouteLinksParam<T>(value: T): T {
	if (typeof value !== "string" || !value.includes("plv_rt=")) return value;
	return value.replace(ROUTE_IN_QUERY, (_, lead: string, more?: string) => (more ? lead : "")) as T;
}
