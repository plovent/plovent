import type { BaseLayoutProps } from "@fumadocs/base-ui/layouts/shared";
import type { MDXComponents } from "mdx/types";
import type { ComponentProps } from "react";
import defaultMdxComponents from "@fumadocs/base-ui/mdx";

import { FileLink } from "../../components/file-link.tsx";
import { Wordmark } from "../../components/logo.tsx";

/**
 * What every docs layout shares: the wordmark leading home. No theme switch:
 * the docs follow the system's light or dark, as the landing page does.
 */
export const baseOptions = (): BaseLayoutProps => ({
	nav: { title: <Wordmark />, url: "/" },
	themeSwitch: { enabled: false },
});

/** A path the site serves as a file, not a page: /llms.txt, a skill's file. */
const isFile = (href: string | undefined) =>
	href !== undefined && href.startsWith("/") && /^\/skills\/|\.(txt|md)$/u.test(href);

/** The components MDX pages are rendered with: Fumadocs' own, but a link to a file a plain one. */
export const mdxComponents = (): MDXComponents => ({
	...defaultMdxComponents,
	a: (props: ComponentProps<"a">) =>
		isFile(props.href) ? <FileLink {...props} /> : <defaultMdxComponents.a {...props} />,
});
