import type { BaseLayoutProps } from "@fumadocs/base-ui/layouts/shared";
import type { MDXComponents } from "mdx/types";
import defaultMdxComponents from "@fumadocs/base-ui/mdx";

import { Wordmark } from "../../components/logo.tsx";

/**
 * What every docs layout shares: the wordmark leading home. No theme switch:
 * the docs follow the system's light or dark, as the landing page does.
 */
export const baseOptions = (): BaseLayoutProps => ({
	nav: { title: <Wordmark />, url: "/" },
	themeSwitch: { enabled: false },
});

/** The components MDX pages are rendered with: Fumadocs' own, for now. */
export const mdxComponents = (): MDXComponents => ({ ...defaultMdxComponents });
