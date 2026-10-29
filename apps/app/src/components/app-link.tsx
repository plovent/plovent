import { Link } from "@tanstack/react-router";
import { type AnchorHTMLAttributes, forwardRef } from "react";

/** The host's pages beside the app's: the person's account. */
const HOST_PAGES = new Set(["/account"]);

/**
 * Kumo's links, through the router. A path in the app keeps what the URL
 * holds, the project and the range, so moving between screens keeps both;
 * anywhere else, the host's own pages among them, is a plain link.
 */
export const AppLink = forwardRef<HTMLAnchorElement, AnchorHTMLAttributes<HTMLAnchorElement>>(
	function AppLink({ href = "/", children, ...rest }, ref) {
		if (!href.startsWith("/") || HOST_PAGES.has(href))
			return (
				<a ref={ref} href={href} {...rest}>
					{children}
				</a>
			);
		return (
			<Link ref={ref} to={href as "/"} search={(previous) => previous} {...rest}>
				{children}
			</Link>
		);
	},
);
