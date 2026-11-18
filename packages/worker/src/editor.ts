/**
 * The props editor at the site's edge (the internal plan's B7, API.md
 * §5.67): a page opened inside the Plovent app's frame by a signed-in
 * person's session (a `pe1.` token, checked by `local.ts`' `editSessionOf`
 * with the project's preview key, as a preview link's is).
 *
 * For that page alone, and only while the session lasts, the Worker:
 *
 * - keeps the session in a cookie of the frame's own (`plovent_edit`,
 *   `SameSite=None; Secure; Partitioned; HttpOnly`): kept only under the
 *   app's site, so the site opened on its own, in a tab, never has it;
 * - lets the app's origin, the one the token names, frame the page: the
 *   page's own `frame-ancestors` replaced with that origin and its
 *   `X-Frame-Options` dropped, every other directive of its policy kept;
 * - serves the editor's script (`/_p/editor.js`, to a request with the
 *   session alone) and puts it in the page, under the page's nonce where it
 *   has one, so a policy allowing `'self'` or the nonce runs it;
 * - shows the slot experiment's variant the session names, as a preview
 *   link does: the visitor's own page (`private, no-store`), out of search,
 *   never the variant cache's, no exposure.
 *
 * The script (`editorOverlay`) outlines each `<plovent-slot>` in a closed
 * shadow root over the page and tells the app's frame which slots the page
 * has and which one the person clicked, with `postMessage` to the app's
 * origin alone; it takes messages from the frame's parent, from that origin,
 * alone. It changes nothing of the page: no element of the site's is
 * written, moved or styled. It reads no cookie, no storage, and asks the
 * network for nothing; the person's credentials stay in the app.
 *
 * This module imports nothing. Published as tsc writes it, it may name none
 * of the deployment's unpublished packages (an editor's token is told by its
 * prefix in `local.ts`, `isEditToken`, the one module built with them), and
 * its test bundles it alone, as a site's bundler would, to run the overlay
 * as served.
 */

/** The cookie an editor's session is kept in, in the app's frame. */
export const EDIT_COOKIE = "plovent_edit";

/** The editor's script's name, below the first-party path: `/_p/editor.js`. */
export const EDITOR_SCRIPT = "editor.js";

/** The session's cookie's value, where the request carries one. */
export function editCookieOf(request: Request): string | undefined {
	for (const pair of (request.headers.get("cookie") ?? "").split(";")) {
		const at = pair.indexOf("=");
		if (at < 0 || pair.slice(0, at).trim() !== EDIT_COOKIE) continue;
		const value = pair.slice(at + 1).trim();
		if (value === "") return undefined;
		try {
			return decodeURIComponent(value);
		} catch {
			return undefined;
		}
	}
	return undefined;
}

/**
 * The cookie keeping an editor's session in the app's frame: `HttpOnly`,
 * `Secure` (`localhost` counts as secure), `SameSite=None` so a page framed
 * by another site sends it, and `Partitioned` so it is kept for that
 * framing site alone; never past the session's own lapse.
 */
export function editCookie(token: string, expiresAt: number, now: number): string {
	const seconds = Math.max(1, Math.floor((expiresAt - now) / 1000));
	return `${EDIT_COOKIE}=${encodeURIComponent(token)}; Path=/; Max-Age=${seconds}; HttpOnly; Secure; SameSite=None; Partitioned`;
}

/** The session's cookie forgotten. */
export const forgetEditCookie = (): string =>
	`${EDIT_COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=None; Partitioned`;

/** A policy's directives with `frame-ancestors` set to `origin` alone, the rest as they were. */
export function framedBy(policy: string, origin: string): string {
	const directives = policy
		.split(";")
		.map((one) => one.trim())
		.filter((one) => one !== "" && !/^frame-ancestors(?:\s|$)/iu.test(one));
	return [...directives, `frame-ancestors ${origin}`].join("; ");
}

/**
 * A page's headers as the editor's frame needs them: each of its policies'
 * `frame-ancestors` the app's origin alone (one added where it has none),
 * `X-Frame-Options` dropped. Its report-only policies are left as they are.
 */
export function editorHeaders(response: Response, origin: string): Response {
	const framed = new Response(response.body, response);
	const policies = response.headers.get("content-security-policy");
	framed.headers.delete("content-security-policy");
	if (policies === null) {
		framed.headers.set("content-security-policy", `frame-ancestors ${origin}`);
	} else {
		// `Headers` joins several policies with a comma, which no directive holds.
		for (const policy of policies.split(",")) {
			framed.headers.append("content-security-policy", framedBy(policy, origin));
		}
	}
	framed.headers.delete("x-frame-options");
	return framed;
}

const ESCAPES: Readonly<Record<string, string>> = {
	"&": "&amp;",
	"<": "&lt;",
	">": "&gt;",
	'"': "&quot;",
	"'": "&#39;",
};
const escaped = (text: string): string =>
	text.replace(/[&<>"']/gu, (char) => ESCAPES[char] ?? char);

/** The tag that loads the editor's script: from the site's own origin, under the page's nonce where it has one. */
export function editorScriptTag(base: string, nonce?: string): string {
	return `<script src="${escaped(`${base}/${EDITOR_SCRIPT}`)}" async${nonce ? ` nonce="${escaped(nonce)}"` : ""}></script>`;
}

/** The response with the editor's script at the end of its `<body>`, as it streams; unchanged where it is not HTML. */
export function withEditorScript(response: Response, tag: string): Response {
	if (
		typeof HTMLRewriter === "undefined" ||
		!(response.headers.get("content-type") ?? "").includes("text/html")
	) {
		return response;
	}
	return new HTMLRewriter()
		.on("body", {
			element(body) {
				body.append(tag, { html: true });
			},
		})
		.transform(response);
}

/**
 * The editor's script, for the session's origin: `editorOverlay`'s source
 * called with it, in a scope of its own. A site's bundler may have named
 * its functions with esbuild's `__name` helper (wrangler's `keep_names`, on
 * by default), which the served source cannot reach: it is given one that
 * names nothing.
 */
export function editorScript(origin: string): string {
	return `"use strict";(function(){var __name=function(f){return f};(${editorOverlay.toString()})(window,document,${JSON.stringify(origin)});})();`;
}

/** The editor's script answered: the session's alone, kept nowhere. */
export function editorScriptResponse(origin: string): Response {
	return new Response(editorScript(origin), {
		headers: {
			"content-type": "text/javascript; charset=utf-8",
			"cache-control": "private, no-store",
			"x-content-type-options": "nosniff",
			"cross-origin-resource-policy": "same-origin",
			"x-robots-tag": "noindex",
		},
	});
}

/** What the overlay says to the app, and is told. */
export const EDITOR_SOURCE = "plovent-editor";

/** The box of an element, or of a range's contents. */
interface Box {
	readonly left: number;
	readonly top: number;
	readonly width: number;
	readonly height: number;
}

/** Of the DOM, what the overlay uses: the Worker's own types have no DOM. */
interface OverlayElement {
	readonly style: { setProperty(name: string, value: string, priority?: string): void };
	textContent: string | null;
	type?: string;
	readonly firstElementChild: { scrollIntoView(options: object): void } | null;
	setAttribute(name: string, value: string): void;
	getAttribute(name: string): string | null;
	appendChild(child: OverlayElement): unknown;
	remove(): void;
	addEventListener(
		type: string,
		listener: (event: { preventDefault(): void; stopPropagation(): void }) => void,
	): void;
	getBoundingClientRect(): Box;
	attachShadow(init: { mode: "closed" | "open" }): OverlayElement;
}

/** Of a window, what the overlay uses. */
export interface OverlayWindow {
	readonly parent: { postMessage(message: unknown, targetOrigin: string): void };
	readonly top?: unknown;
	readonly self?: unknown;
	readonly scrollY: number;
	readonly location: { readonly pathname: string };
	requestAnimationFrame(callback: () => void): unknown;
	matchMedia?(query: string): { readonly matches: boolean };
	addEventListener(
		type: string,
		listener: (event: { source: unknown; origin: string; data: unknown }) => void,
		options?: object,
	): void;
	readonly MutationObserver: new (callback: (records: readonly { target: unknown }[]) => void) => {
		observe(target: unknown, options: object): void;
	};
}

/** Of a document, what the overlay uses. */
export interface OverlayDocument {
	readonly documentElement: OverlayElement;
	readonly body: OverlayElement | null;
	createElement(name: string): OverlayElement;
	createRange(): { selectNodeContents(node: unknown): void; getBoundingClientRect(): Box };
	querySelectorAll(selector: string): Iterable<OverlayElement>;
}

/**
 * The overlay, run in the framed page. Self-contained, as its source is
 * served whole (`editorScript`): it refers to nothing outside itself. It
 * outlines the page's slots and says which one is clicked; it writes no
 * element of the page's and styles none, its own drawn in a closed shadow
 * root with the CSSOM (which a page's style policy does not refuse).
 */
export function editorOverlay(w: OverlayWindow, d: OverlayDocument, origin: string): void {
	// Only in a frame: a page opened on its own is the site's, as it is.
	if ((w.parent as unknown) === w || (w.top !== undefined && w.top === w.self)) return;
	const SOURCE = "plovent-editor";
	const parent = w.parent;
	const host = d.createElement("plovent-editor");
	const style = (element: OverlayElement, properties: Record<string, string>) => {
		for (const [name, value] of Object.entries(properties)) {
			element.style.setProperty(name, value, "important");
		}
	};
	style(host, {
		position: "fixed",
		inset: "0",
		"pointer-events": "none",
		"z-index": "2147483647",
		margin: "0",
		padding: "0",
		border: "0",
		background: "transparent",
		display: "block",
	});
	const root = host.attachShadow({ mode: "closed" });
	d.documentElement.appendChild(host);
	let selected: string | null = null;
	let boxes: { slot: OverlayElement; key: string; box: OverlayElement; label: OverlayElement }[] =
		[];
	const say = (message: Record<string, unknown>) => {
		parent.postMessage({ source: SOURCE, ...message }, origin);
	};
	const rectOf = (slot: OverlayElement) => {
		// A slot's element may be `display: contents`: its contents' box, then.
		const range = d.createRange();
		range.selectNodeContents(slot);
		const inner = range.getBoundingClientRect();
		const own = slot.getBoundingClientRect();
		return own.width > 0 || own.height > 0 ? own : inner;
	};
	const listed = () =>
		boxes.map((one) => {
			const rect = rectOf(one.slot);
			return {
				slot: one.key,
				spec: one.slot.getAttribute("data-spec"),
				top: Math.round(rect.top + w.scrollY),
				height: Math.round(rect.height),
			};
		});
	const place = () => {
		for (const one of boxes) {
			const rect = rectOf(one.slot);
			const on = one.key === selected;
			style(one.box, {
				position: "absolute",
				left: `${rect.left}px`,
				top: `${rect.top}px`,
				width: `${Math.max(rect.width, 8)}px`,
				height: `${Math.max(rect.height, 8)}px`,
				outline: on ? "3px solid #ff5e1f" : "2px dashed rgb(255 94 31 / 0.8)",
				"outline-offset": "2px",
				background: on ? "rgb(255 94 31 / 0.08)" : "transparent",
				"border-radius": "4px",
				"box-sizing": "border-box",
				"pointer-events": "none",
			});
			style(one.label, {
				position: "absolute",
				left: "0",
				top: rect.top < 28 ? "0" : "-26px",
				"pointer-events": "auto",
				cursor: "pointer",
				font: "600 12px/1.4 system-ui, -apple-system, 'Segoe UI', sans-serif",
				color: "#fff",
				background: on ? "#ff5e1f" : "rgb(17 17 17 / 0.92)",
				border: "0",
				"border-radius": "999px",
				padding: "3px 10px",
				margin: "0",
				"min-height": "24px",
				"white-space": "nowrap",
			});
			one.label.setAttribute("aria-pressed", on ? "true" : "false");
		}
	};
	let queued = false;
	const later = () => {
		if (queued) return;
		queued = true;
		w.requestAnimationFrame(() => {
			queued = false;
			place();
		});
	};
	const scan = () => {
		const slots = [...d.querySelectorAll("plovent-slot[data-slot]")];
		for (const one of boxes) one.box.remove();
		boxes = slots.map((slot) => {
			const key = slot.getAttribute("data-slot") ?? "";
			const box = d.createElement("div");
			const label = d.createElement("button");
			label.type = "button";
			label.textContent = key;
			label.setAttribute("aria-label", `Edit the slot ${key}`);
			label.addEventListener("click", (event) => {
				event.preventDefault();
				event.stopPropagation();
				selected = key;
				place();
				say({ type: "select", slot: key });
			});
			box.appendChild(label);
			root.appendChild(box);
			return { slot, key, box, label };
		});
		place();
		say({ type: "slots", path: w.location.pathname, slots: listed() });
	};
	w.addEventListener("message", (event) => {
		if (event.source !== parent || event.origin !== origin) return;
		const data = event.data as { source?: unknown; type?: unknown; slot?: unknown } | null;
		if (!data || data.source !== SOURCE) return;
		if (data.type === "highlight" && (typeof data.slot === "string" || data.slot === null)) {
			selected = data.slot;
			place();
			const found = boxes.find((one) => one.key === selected);
			if (found) {
				const reduced = w.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
				found.slot.firstElementChild?.scrollIntoView({
					block: "center",
					behavior: reduced ? "auto" : "smooth",
				});
			}
		} else if (data.type === "rescan") {
			scan();
		}
	});
	w.addEventListener("scroll", later, { passive: true, capture: true });
	w.addEventListener("resize", later, { passive: true });
	let pending: ReturnType<typeof setTimeout> | undefined;
	new w.MutationObserver((records) => {
		// Its own drawing is in its shadow root, which the page's observer does not see.
		if (!records.some((record) => record.target !== host)) return;
		if (pending !== undefined) clearTimeout(pending);
		pending = setTimeout(scan, 150);
	}).observe(d.body ?? d.documentElement, { childList: true, subtree: true });
	scan();
	say({ type: "ready", path: w.location.pathname });
}
