/**
 * Types for the modules `@plovent/vite` serves. Add them to a project's
 * types: `"types": ["@plovent/vite/client"]` in tsconfig.json, or
 * `/// <reference types="@plovent/vite/client" />`.
 */

declare module "virtual:plovent/release" {
	/** The build's release, or null where nothing named one. */
	export const release: {
		name: string;
		/** The version, with a build number after a `+` where there is one. */
		version: string;
		commit?: string;
		branch?: string;
		/** The deployment's id for it: in the browser, where the build made or found it. */
		id?: string;
	} | null;
}

declare module "virtual:plovent/client" {
	import type { PostHog } from "@plovent/browser";

	/**
	 * The page's client, `@plovent/browser` started against the deployment: in
	 * the browser. Undefined on a server, and where capture is off or not
	 * configured.
	 */
	export const plovent: Promise<PostHog> | undefined;
	/**
	 * An event of the site's own: the client's `capture`, once it has
	 * started; with `capture: "beacon"`, sent by the page's beacon,
	 * cookieless, once (a name starting with `$` refused, and a property's
	 * left out). Nothing on a server, nor where capture is off.
	 */
	export function capture(event: string, properties?: Record<string, unknown>): void;
	export { release } from "virtual:plovent/release";
}

declare module "virtual:plovent/bootstrap" {
	/** Where a page leaves its bootstrap for the client: `window.__PLOVENT_BOOTSTRAP__`. */
	export const BOOTSTRAP_GLOBAL: "__PLOVENT_BOOTSTRAP__";
	/**
	 * A script's text that leaves `value` where the client reads it as it
	 * starts: what a server evaluated for the request, such as its flags. Put
	 * it in the page's head, before the client's script. Safe to inline.
	 */
	export function bootstrapScript(value: unknown): string;
}

declare module "virtual:plovent/consent" {
	import type { ConsentOptions } from "@plovent/browser";

	/** The plugin's options for the banner: its privacy page, position and words. */
	export const options: ConsentOptions;
	export {
		CONSENT_ELEMENT,
		CONSENT_OPEN_ATTRIBUTE,
		defineConsentElement,
		mountConsent,
		openConsent,
	} from "@plovent/browser/consent";
}

declare module "virtual:plovent/privacy" {
	import type { NoticeHtmlOptions, PrivacyNotice } from "@plovent/browser/privacy";

	/** The deployment's privacy notice for the project, as a page to link to; undefined without a host and token. */
	export const privacyUrl: string | undefined;
	/**
	 * The notice, from the deployment: as JSON by default, to render with
	 * `noticeHtml`. Throws where it cannot be had, saying why: an unknown
	 * token, a deployment that cannot be reached. A failed static build, or
	 * an error page, rather than a privacy page without its notice.
	 */
	export function privacyNotice(asked?: {
		format?: "json";
		required?: true;
	}): Promise<PrivacyNotice>;
	/** The notice, or null where it cannot be had, with a warning: for a page that shows its own fallback. */
	export function privacyNotice(asked: {
		format?: "json";
		required: false;
	}): Promise<PrivacyNotice | null>;
	/** The notice as a standalone page of HTML, or as Markdown. */
	export function privacyNotice(asked: {
		format: "html" | "markdown";
		required?: true;
	}): Promise<string>;
	export function privacyNotice(asked: {
		format: "html" | "markdown";
		required: false;
	}): Promise<string | null>;
	/** As `{ format }`. */
	export function privacyNotice(format: "json"): Promise<PrivacyNotice>;
	export function privacyNotice(format: "html" | "markdown"): Promise<string>;
	/** The notice's sections as HTML for a page's own markup, escaped. */
	export function noticeHtml(notice: PrivacyNotice, options?: NoticeHtmlOptions): string;
}

declare module "virtual:plovent/server" {
	import type { WorkerOptions } from "@plovent/worker";

	/**
	 * The site's own server's configuration for `@plovent/worker`, from the
	 * build: the project's public token, the deployment's origin, the release,
	 * and the server options. Null where the server does nothing, and in the
	 * browser.
	 */
	const config: WorkerOptions | null;
	export default config;
	/**
	 * The project's live slot variants, by slot, as the build had them from
	 * the deployment: what the build's own prerender renders each slot's
	 * fragments with. Null where it had none.
	 */
	export const prerenderSlots: Readonly<
		Record<string, ReadonlyArray<{ flag: string; variant: string; value: unknown }>>
	> | null;
	/**
	 * The build's slot data for `@plovent/worker` (`SlotManifest`, from
	 * `plovent/slots.js` beside the Worker): the catalogue's route map and
	 * the prerendered pages' slot fragments. Null in development, and where
	 * the build wrote none.
	 */
	export function slotData(): Promise<unknown>;
}

interface ImportMetaEnv {
	/** The build's release version, where it has one. */
	readonly PLOVENT_RELEASE?: string;
}
