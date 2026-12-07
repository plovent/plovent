import type { BaseLayoutProps } from "@fumadocs/base-ui/layouts/shared";
import type { MDXComponents } from "mdx/types";
import type { ComponentProps } from "react";
import defaultMdxComponents from "@fumadocs/base-ui/mdx";

import { FileLink } from "../../components/file-link.tsx";
import { Wordmark } from "../../components/logo.tsx";
import { ThemeToggle } from "../../components/theme-toggle.tsx";

/**
 * What every docs layout shares: the wordmark leading home, and the site's own
 * theme switch where Fumadocs would put its own, so one choice holds for the
 * landing page and the docs alike (Fumadocs' theme provider stays off).
 */
export const baseOptions = (): BaseLayoutProps => ({
	nav: { title: <Wordmark />, url: "/" },
	themeSwitch: { enabled: true },
	slots: { themeSwitch: ThemeToggle },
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
