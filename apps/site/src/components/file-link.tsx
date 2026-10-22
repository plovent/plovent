import type { ComponentProps } from "react";

/**
 * A link to a file the site serves, /llms.txt or a skill's: a plain one, which
 * the browser loads; the router would take it for a page and render nothing.
 */
export function FileLink({ children, ...props }: ComponentProps<"a">) {
	return <a {...props}>{children}</a>;
}
