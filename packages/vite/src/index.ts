/**
 * `@plovent/vite`: Plovent for a Vite site on Cloudflare, TanStack Start's
 * among them. Source maps uploaded for error tracking, the build's release
 * worked out and sent with exceptions, and Plovent's own browser client,
 * `@plovent/browser`, started against the deployment. See README.md.
 */

import { plovent } from "./plugin.ts";

export { DeploymentError } from "@plovent/cli";
export type { PublicRelease as Release } from "./client-module.ts";
export {
	type CaptureOptions,
	type IntegrationHints,
	plovent,
	type PloventOptions,
	type ServerOptions,
	type SiteToolsSetting,
	type SourcemapOptions,
} from "./plugin.ts";
export type { ReleaseOptions } from "@plovent/cli";
export { finishSlotFragments } from "./slot-fragments.ts";
export { type LlmsTxtOptions, llmsTxtOf, writeLlmsTxt } from "./llms-txt.ts";
export { checkHeads, type HeadReport, reportHeads, type SeoOptions } from "./seo.ts";

export default plovent;
