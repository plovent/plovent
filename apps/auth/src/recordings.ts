/**
 * The recordings pages (API.md §9, REPLAY.md §5): where a person, signed in
 * here, watches a session recording, and finds one.
 *
 * - `GET /recordings/{session_id}?project=…` is the player: rrweb's Replayer,
 *   the recorder's own release, bundled into this Worker's assets
 *   (`player/`, `scripts/build-player.mjs`), with what happened beside it;
 *   from `at` (epoch ms) where the link names a moment. With `still=1`, the
 *   still in its place: the page at that moment (`page`, where one is named)
 *   drawn whole with no controls, framed by this origin's own pages alone,
 *   the app's, under a variant's heatmap (`player/still.ts`). With
 *   `preview=1`, its most telling moment, small, for the app's lists of
 *   recordings to frame and play on hover (`player/preview.ts`).
 * - `GET /recordings/{session_id}/snapshots`, `…/timeline` and
 *   `…/cloudflare` are what the player fetches: the API's, asked server side
 *   as the person, the blocks passed on as stored, to be inflated in the
 *   browser as they arrive; `cloudflare` for where its requests' traces are.
 * - `GET /recordings?project=…` lists the project's recordings, newest first:
 *   the recordings question (API.md §5.8).
 *
 * Every call asks the deployment's API as the person, as the approval page
 * does (`approvals.ts`): a token of its own for each, signed with the keys
 * the JWKS publishes, five minutes long, for `/v0/recordings` alone (its
 * audience) and `purpose: "recordings"`, carrying `session_recording:read`
 * and nothing more. The API takes it on a recording's routes and on the
 * recordings question, nowhere else. A person whose cap lacks that scope is
 * told so, and no token is made. A person signed in as an API token watches
 * only while the token lasts (`recheckSignedIn`): revoked or expired since,
 * a page sends them to sign in again and the player's calls are refused.
 *
 * The page's one script is a module of this origin's, under the shell's CSP
 * and its nonce; nothing is evaluated. The recorded page is rebuilt in an
 * iframe sandboxed `allow-same-origin` alone, so none of its scripts run, and
 * it inherits this page's CSP: what a recorded page shows is let in — its
 * styles, images, fonts and media from any https origin, and inline styles —
 * and nothing it could run.
 */

import { type Auth, BASE_PATH, tokenFinder } from "./auth.ts";
import type { Env } from "./env.ts";
import { escape, page } from "./pages.ts";
import { SET_UP, notSetUp } from "./owner-link.ts";
import { describeProjects, parseProjects } from "./projects.ts";
import { capOf } from "./scopes.ts";
import { recheckSignedIn } from "./token-sign-in.ts";

/** What watching a recording needs: in the person's cap, and so in their token. */
export const RECORDING_SCOPE = "session_recording:read";

/** A session id as capture keeps one (REPLAY.md §3). */
const SESSION = /^[A-Za-z0-9-]{1,70}$/;
const PROJECT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const TOKEN_SECONDS = 300;
/** Recordings a page of the list. */
const PAGE_SIZE = 50;
/** The list's windows, as the recordings question takes them, and as the page says them; the default first. */
const WINDOWS: Readonly<Record<string, readonly [string, string]>> = {
	"7d": ["Last 7 days", "in the last 7 days"],
	"24h": ["Last 24 hours", "in the last 24 hours"],
	"30d": ["Last 30 days", "in the last 30 days"],
};

/** The audience the recordings pages' token is for: the API's recordings, where the MCP endpoint is. */
export const recordingsAudience = (env: Pick<Env, "MCP_RESOURCE">) =>
	new URL("/v0/recordings", env.MCP_RESOURCE).toString();

type User = { id: string; name: string; scopes?: string; projects?: unknown };

/**
 * The CSP over the shell's: the player's own stylesheet, and what a recorded
 * page shows, which the replay's iframe inherits. Scripts stay the shell's,
 * its nonce alone.
 */
const DIRECTIVES = {
	"style-src": "'self' 'unsafe-inline' https:",
	"img-src": "'self' https: data: blob:",
	"font-src": "'self' https: data:",
	"media-src": "'self' https: data: blob:",
	"connect-src": "'self'",
	"object-src": "'none'",
	"worker-src": "'none'",
};

const STYLESHEET = `<link rel="stylesheet" href="/assets/recordings.css">`;

/**
 * A recordings page: the shell, wide, with this CSP and the stylesheet, and
 * where it plays, its module: the player's (`recordings`), the still's or the preview's.
 */
const view = (
	title: string,
	body: string,
	status = 200,
	script: "recordings" | "still" | "preview" | null = null,
) =>
	page(title, body, "", {
		status,
		wide: true,
		directives: DIRECTIVES,
		head: (nonce) =>
			`${STYLESHEET}${script ? `<script type="module" src="/assets/${script}.js" nonce="${nonce}"></script>` : ""}`,
	});

/**
 * A still's or a preview's answer, whatever it says (a refusal among them): framed by this
 * origin's own pages, the app's, where every other recordings page is framed
 * by nothing. A redirect to sign in is left as it is, and the sign-in page
 * stays unframed.
 */
function frameable(response: Response): Response {
	const csp = response.headers.get("content-security-policy");
	if (csp === null) return response;
	const headers = new Headers(response.headers);
	headers.set(
		"content-security-policy",
		csp.replace("frame-ancestors 'none'", "frame-ancestors 'self'"),
	);
	headers.set("x-frame-options", "SAMEORIGIN");
	return new Response(response.body, { status: response.status, headers });
}

/** A moment of a recording, as a link names it: epoch ms. */
const MOMENT = /^[0-9]{1,15}$/;
/** The page a still is of, at most as long as a URL the API keeps. */
const MOST_PAGE = 2048;

/**
 * What a recording's link asks beside it: `at`, a moment to begin from (the
 * player seeks there; the still is taken there); `still=1`, the still in
 * place of the player; `page`, the address the still is of; and `preview=1`,
 * the preview in place of either.
 */
interface Asked {
	at: number | null;
	still: boolean;
	preview: boolean;
	page: string | null;
}

function askedOf(url: URL): Asked {
	const at = url.searchParams.get("at") ?? "";
	const page = url.searchParams.get("page") ?? "";
	return {
		at: MOMENT.test(at) ? Number(at) : null,
		still: url.searchParams.get("still") === "1",
		preview: url.searchParams.get("preview") === "1",
		page: page !== "" && page.length <= MOST_PAGE ? page : null,
	};
}

/** A token for the person, for the recordings' calls alone. */
async function recordingsToken(env: Env, auth: Auth, user: User): Promise<string> {
	const projects = parseProjects(user.projects);
	const now = Math.floor(Date.now() / 1000);
	const { token } = await auth.api.signJWT({
		body: {
			payload: {
				sub: user.id,
				iss: `${env.AUTH_URL}${BASE_PATH}`,
				aud: recordingsAudience(env),
				iat: now,
				exp: now + TOKEN_SECONDS,
				purpose: "recordings",
				name: user.name,
				scope: RECORDING_SCOPE,
				...(projects === null ? {} : { projects }),
			},
		},
	});
	return token;
}

/** The API, asked as the person, in the project named, or the one the API picks. */
async function askApi(
	env: Env,
	token: string,
	project: string | null,
	path: string,
	init: RequestInit = {},
): Promise<Response> {
	const headers = new Headers(init.headers);
	headers.set("authorization", `Bearer ${token}`);
	if (project) headers.set("x-plovent-project", project);
	return env.API.fetch(`https://api.internal${path}`, { ...init, headers });
}

/** What the API said of a refusal, or its status. */
async function detailOf(response: Response): Promise<string> {
	const body = (await response.json().catch(() => null)) as { detail?: unknown } | null;
	return typeof body?.detail === "string" ? body.detail : `the API answered ${response.status}`;
}

const reply = (body: unknown, status: number, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(body), {
		status,
		headers: {
			"content-type": "application/json",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			...headers,
		},
	});

/** The project a page names: none, for the API's own choice; undefined, a name that is none. */
function projectOf(url: URL): string | null | undefined {
	const project = url.searchParams.get("project");
	if (project === null || project === "") return null;
	return PROJECT.test(project) ? project : undefined;
}

const withProject = (path: string, project: string | null) =>
	project ? `${path}?${new URLSearchParams({ project })}` : path;

/**
 * The person signed in, if they may watch recordings in this project; else
 * what they are answered: a page sent to sign in first and back, or told
 * plainly why not; a call from the player, its JSON.
 */
async function viewer(
	request: Request,
	env: Env,
	auth: Auth,
	project: string | null,
	back: string,
	asJson: boolean,
): Promise<{ user: User } | { refused: Response }> {
	const url = new URL(request.url);
	const session = await auth.api.getSession({ headers: request.headers });
	const toSignIn = () =>
		Response.redirect(
			new URL(`/sign-in?${new URLSearchParams({ next: back })}`, url).toString(),
			302,
		);
	if (!session) {
		if (asJson) return { refused: reply({ detail: "sign in to watch recordings" }, 401) };
		return { refused: toSignIn() };
	}
	// Held at their account until they can sign in again, and get back in (`notSetUp`).
	if (await notSetUp(await auth.$context, session.user)) {
		if (asJson)
			return {
				refused: reply(
					{
						detail: "finish setting up your sign-in first, at /account: a passkey or a password",
					},
					403,
				),
			};
		return { refused: Response.redirect(new URL(SET_UP, url).toString(), 302) };
	}
	// Signed in as an API token: only while the API still has it, as an approval is decided.
	const lasts = await recheckSignedIn(
		await auth.$context,
		session.user,
		env.TOKENS ? tokenFinder(env.TOKENS) : null,
	);
	if (lasts === "gone") {
		if (asJson)
			return {
				refused: reply(
					{ detail: "the API token you signed in with was revoked or has expired: sign in again" },
					401,
				),
			};
		return { refused: toSignIn() };
	}
	if (lasts === "unknown") {
		const detail = "the API token you signed in with could not be checked: try again shortly";
		return {
			refused: asJson
				? reply({ detail }, 503, { "retry-after": "5" })
				: view(
						"Try again shortly",
						`<h1>Try again shortly</h1><p class="lead">The API token you signed in with could not be checked just now.</p>`,
						503,
					),
		};
	}
	const user = session.user as User;
	const signedIn = `<p class="muted">Signed in as ${escape(user.name)}. <a href="/account">Your account</a></p>`;
	if (!capOf(user.scopes).includes(RECORDING_SCOPE)) {
		const detail = `watching a recording needs \`${RECORDING_SCOPE}\`, which your sign-in may not grant`;
		return {
			refused: asJson
				? reply({ detail }, 403)
				: view(
						"Not available",
						`<h1>You cannot watch recordings here</h1><p class="lead">Watching a recording needs <code>${RECORDING_SCOPE}</code>, and your sign-in may not grant it. Whoever runs this deployment can add it to your account, or to the API token or the Access group you sign in with.</p>${signedIn}`,
						403,
					),
		};
	}
	const projects = parseProjects(user.projects);
	const outside =
		projects !== null &&
		!projects.includes("*") &&
		(projects.length === 0 || (project !== null && !projects.includes(project)));
	if (outside) {
		const detail = `your sign-in acts on ${describeProjects(projects)}${project ? `, not “${project}”` : ""}`;
		return {
			refused: asJson
				? reply({ detail }, 403)
				: view(
						"Not available",
						`<h1>${project ? `You do not act on the project “${escape(project)}”` : "You act on no project"}</h1><p class="lead">Your sign-in acts on ${escape(describeProjects(projects))}. Whoever runs this deployment can give you more.</p>${signedIn}`,
						403,
					),
		};
	}
	return { user };
}

/** `/recordings`, and under it: the list, a recording, and what its player fetches. */
export async function recordings(request: Request, env: Env, auth: Auth): Promise<Response> {
	const url = new URL(request.url);
	const parts = url.pathname.split("/").slice(2);
	const project = projectOf(url);
	const [id, what, ...rest] = parts;
	if (
		project === undefined ||
		rest.length > 0 ||
		(id !== undefined && id !== "" && !SESSION.test(id))
	) {
		return view(
			"Not found",
			`<h1>No such recording</h1><p class="lead">This link names no recording.</p>`,
			404,
		);
	}
	if (!id) return list(request, env, auth, project);
	if (what === undefined) {
		const asked = askedOf(url);
		const answer = await recordingPage(request, env, auth, id, project, asked);
		return asked.still || asked.preview ? frameable(answer) : answer;
	}
	if (what === "snapshots" || what === "timeline" || what === "cloudflare") {
		return recordingData(request, env, auth, id, project, what);
	}
	return new Response("Not found", { status: 404 });
}

/** A recording's summary, as `GET /v0/recordings/{id}` answers it, so far as the page shows it. */
interface Summary {
	start_time?: string;
	recording_duration?: number;
	active_seconds?: number;
	click_count?: number;
	keypress_count?: number;
	console_error_count?: number;
	start_url?: string | null;
	snapshot_source?: string;
	ongoing?: boolean;
}

/** `2026-10-16 09:12:05 UTC` */
const when = (iso: string) => iso.replace("T", " ").replace(/(\.\d+)?Z$/, " UTC");

/** Seconds as people say them: `45s`, `3m 12s`, `1h 02m`. */
function lasted(seconds: number): string {
	const s = Math.max(0, Math.round(seconds));
	if (s < 60) return `${s}s`;
	if (s < 3600) return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;
	return `${Math.floor(s / 3600)}h ${String(Math.floor((s % 3600) / 60)).padStart(2, "0")}m`;
}

const plural = (count: number, one: string, many: string) =>
	`${count.toLocaleString("en")} ${count === 1 ? one : many}`;

/** A page's address without its scheme, as a title reads it. */
const shortPage = (url: string) => url.replace(/^https?:\/\//, "").replace(/\/$/, "");

/** What the summary says of a recording, under its title: when, how long, and its clicks, keys and errors. */
function factsOf(summary: Summary): string {
	const facts = [
		summary.start_time
			? `<time datetime="${escape(summary.start_time)}" data-local>${escape(when(summary.start_time))}</time>`
			: "",
		typeof summary.recording_duration === "number"
			? `${lasted(summary.recording_duration)}${typeof summary.active_seconds === "number" ? `, ${lasted(summary.active_seconds)} active` : ""}`
			: "",
		typeof summary.click_count === "number" ? plural(summary.click_count, "click", "clicks") : "",
		summary.keypress_count ? plural(summary.keypress_count, "key press", "key presses") : "",
		typeof summary.console_error_count === "number"
			? `<span${summary.console_error_count > 0 ? ' class="bad"' : ""}>${plural(summary.console_error_count, "console error", "console errors")}</span>`
			: "",
		summary.snapshot_source === "mobile" ? "Mobile app" : "",
		summary.ongoing ? "Still recording" : "",
	].filter(Boolean);
	return `<ul class="facts">${facts.map((fact) => `<li>${fact}</li>`).join("")}</ul>`;
}

/** The player's icons, drawn here as this page has no script but the player's: 20 by 20, in the text's colour. */
const icon = (path: string) =>
	`<svg viewBox="0 0 20 20" aria-hidden="true" focusable="false">${path}</svg>`;
const stroked = (d: string) =>
	icon(
		`<path d="${d}" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`,
	);
const ICONS = {
	play: icon(
		`<path class="of-play" d="M6 3.9v12.2c0 .7.8 1.1 1.4.7l9-6.1a.9.9 0 0 0 0-1.4l-9-6.1C6.8 2.8 6 3.2 6 3.9z" fill="currentColor"/><path class="of-pause" d="M5.5 3.5h3v13h-3zM11.5 3.5h3v13h-3z" fill="currentColor"/>`,
	),
	back: stroked("M4 4v4h4M4.3 8A6.5 6.5 0 1 1 3.5 11"),
	forward: stroked("M16 4v4h-4M15.7 8A6.5 6.5 0 1 0 16.5 11"),
	full: stroked("M3.5 7.5v-4h4M12.5 3.5h4v4M16.5 12.5v4h-4M7.5 16.5h-4v-4"),
	link: stroked(
		"M8.5 11.5a3 3 0 0 0 4.2 0l2.6-2.6a3 3 0 0 0-4.2-4.2l-1 1M11.5 8.5a3 3 0 0 0-4.2 0l-2.6 2.6a3 3 0 0 0 4.2 4.2l1-1",
	),
	previous: stroked("M12 4.5 6.5 10l5.5 5.5"),
	next: stroked("M8 4.5 13.5 10 8 15.5"),
};

/** The player's keys, as its dialog lists them. */
const KEYS: ReadonlyArray<readonly [string, string]> = [
	["Space or K", "Play or pause"],
	["← and →", "Five seconds back or on"],
	["J and L", "Ten seconds back or on"],
	["P and N", "The entry before or after, in What happened"],
	["Shift P and Shift N", "The recording before or after, in the list you came from"],
	["&lt; and &gt;", "Slower or faster"],
	["S", "Skip inactivity, or play it"],
	["F", "Full screen"],
	["C", "Copy a link to this moment"],
	["Home and End", "The start or the end"],
	["?", "These keys"],
];

/** `GET /recordings/{id}`: the player. */
async function recordingPage(
	request: Request,
	env: Env,
	auth: Auth,
	id: string,
	project: string | null,
	asked: Asked,
): Promise<Response> {
	const seen = await viewer(
		request,
		env,
		auth,
		project,
		// Back to the moment named, too, once signed in.
		asked.at === null || asked.still
			? withProject(`/recordings/${id}`, project)
			: `/recordings/${id}?${new URLSearchParams({ ...(project ? { project } : {}), at: String(asked.at) })}`,
		false,
	);
	if ("refused" in seen) return seen.refused;
	const token = await recordingsToken(env, auth, seen.user);
	const [summaryAnswer, sourcesAnswer] = await Promise.all([
		// A preview says nothing of it, and a list asks many: its blocks alone.
		asked.preview ? null : askApi(env, token, project, `/v0/recordings/${id}`),
		askApi(env, token, project, `/v0/recordings/${id}/snapshots`),
	]);
	const signedIn = `<p class="muted">Signed in as ${escape(seen.user.name)}.</p>`;
	// The app's list, with its filters, for a person whose sign-in reads the app's questions; else this Worker's own.
	const listed = capOf(seen.user.scopes).includes("query:read") ? "/replays" : "/recordings";
	const crumbs = `<p class="crumbs"><a id="list" href="${escape(withProject(listed, project))}">${ICONS.previous}${listed === "/replays" ? "Replays" : "Recordings"}</a></p>`;
	// A summary not read, its body let go.
	if (summaryAnswer && summaryAnswer.status !== 200) await summaryAnswer.body?.cancel();
	if (sourcesAnswer.status === 404) {
		await sourcesAnswer.body?.cancel();
		return view(
			"No such recording",
			`${crumbs}<h1>No recording of this session</h1><p class="lead">There is no recording <code>${escape(id)}</code>${project ? ` in the project “${escape(project)}”` : ""}: it was not recorded, or it has expired or been deleted.</p>${signedIn}`,
			404,
		);
	}
	if (sourcesAnswer.status !== 200) {
		const refused = sourcesAnswer.status === 401 || sourcesAnswer.status === 403;
		return view(
			"Not available",
			`${crumbs}<h1>${refused ? "This recording is not yours to watch" : "This recording cannot be shown"}</h1><p class="lead">${escape(await detailOf(sourcesAnswer))}</p>${signedIn}`,
			refused ? 403 : 502,
		);
	}
	const { sources = [] } = (await sourcesAnswer.json()) as {
		sources?: Array<{ start_timestamp?: string; end_timestamp?: string }>;
	};
	const blocks = sources
		.map((source): [number, number] => [
			Date.parse(source.start_timestamp ?? ""),
			Date.parse(source.end_timestamp ?? ""),
		])
		.filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end));
	const summary =
		summaryAnswer?.status === 200
			? (((await summaryAnswer.json()) as { recording?: Summary }).recording ?? null)
			: null;
	if (asked.preview) return previewPage(id, project, blocks.length);
	if (asked.still) return stillPage(id, project, blocks, asked);
	const title = summary?.start_url ? shortPage(summary.start_url) : "Recording";
	const heading = `<header class="top"><div>${crumbs}<h1 title="${escape(summary?.start_url ?? "")}">${escape(title)}</h1>${summary ? factsOf(summary) : `<p class="lead">Its summary is not in yet: a recording is listed within minutes of its first block, and plays from its blocks meanwhile.</p>`}</div><nav class="queue" id="queue" aria-label="Recordings in the list" hidden><a id="previous" title="Previous recording (Shift P)">${ICONS.previous}<span class="visually-hidden">Previous recording</span></a><span id="place"></span><a id="next" title="Next recording (Shift N)">${ICONS.next}<span class="visually-hidden">Next recording</span></a></nav></header>`;
	if (blocks.length === 0) {
		return view("Recording", `${heading}<p>It has nothing to play yet.</p>${signedIn}`);
	}
	const start = blocks.reduce((first, [from]) => Math.min(first, from), Number.POSITIVE_INFINITY);
	const end = blocks.reduce((last, [, to]) => Math.max(last, to), start);
	const speeds = [0.5, 1, 2, 4, 8, 16]
		.map((speed) => `<option value="${speed}"${speed === 1 ? " selected" : ""}>${speed}×</option>`)
		.join("");
	const total = Math.max(0, end - start);
	return view(
		title === "Recording" ? title : `Recording of ${title}`,
		`${heading}
<div class="recording" id="recording" data-session="${escape(id)}" data-project="${escape(project ?? "")}" data-blocks="${escape(JSON.stringify(blocks))}" data-play="play"${asked.at === null ? "" : ` data-at="${asked.at}"`}>
<div class="player" id="player">
<div class="page-bar"><span class="address" id="address"></span><span id="window" hidden></span><span id="viewport"></span></div>
<div class="stage" id="stage"><p class="stage-note" id="stage-note">Loading the recording…<noscript> The player needs JavaScript.</noscript></p><button type="button" class="over" id="over" tabindex="-1" aria-hidden="true"><span class="big">${ICONS.play}</span></button><p class="flash" id="flash" role="status"></p></div>
<div class="controls">
<div class="track" id="track"><label for="seek" class="visually-hidden">Position</label><input type="range" id="seek" min="0" max="${total}" step="1000" value="0" disabled></div>
<button type="button" class="plain" id="play" disabled aria-keyshortcuts="Space K">${ICONS.play}<span class="visually-hidden" id="play-label">Play</span></button>
<button type="button" class="plain" id="back" title="Ten seconds back (J)" aria-label="Ten seconds back">${ICONS.back}</button>
<button type="button" class="plain" id="forward" title="Ten seconds on (L)" aria-label="Ten seconds on">${ICONS.forward}</button>
<span class="time" id="time">0:00</span>
<span class="muted" id="waiting" hidden>Waiting for the rest of the recording</span>
<span class="muted" id="progress"></span>
<span class="gap"></span>
<span class="check"><input type="checkbox" id="skip" checked><label for="skip">Skip inactivity</label></span>
<span class="speed"><label for="speed">Speed</label> <select id="speed">${speeds}</select></span>
<button type="button" class="plain" id="link" title="Copy a link to this moment (C)" aria-label="Copy a link to this moment">${ICONS.link}</button>
<button type="button" class="plain" id="help" title="Keys (?)" aria-label="Keys">?</button>
<button type="button" class="plain" id="full" title="Full screen (F)" aria-label="Full screen">${ICONS.full}</button>
</div>
</div>
<aside class="timeline" id="timeline" aria-labelledby="timeline-heading" hidden><h2 id="timeline-heading">What happened</h2><input type="search" aria-label="Search what happened" placeholder="Search"><div class="filters" role="group" aria-label="Show"></div><p class="muted" id="timeline-none" hidden>Nothing matches.</p><ol></ol></aside>
</div>
<dialog id="keys" aria-labelledby="keys-heading"><h2 id="keys-heading">Keys</h2><dl>${KEYS.map(([key, what]) => `<div><dt>${key}</dt><dd>${what}</dd></div>`).join("")}</dl><form method="dialog"><button class="secondary">Close</button></form></dialog>
<p class="muted foot">None of the recorded page's scripts run, and canvases show as first drawn. Session <code>${escape(id)}</code>. Signed in as ${escape(seen.user.name)}.</p>`,
		200,
		"recordings",
	);
}

/**
 * `GET /recordings/{id}?still=1&at=…&page=…`: the still, the page as the
 * visitor saw it at a moment, rebuilt and drawn whole with no controls
 * (`player/still.ts`), which tells the app framing it its size. Where there
 * is nothing to rebuild, it says so in the frame.
 */
function stillPage(
	id: string,
	project: string | null,
	blocks: Array<[number, number]>,
	asked: Asked,
): Response {
	if (blocks.length === 0) {
		return view(
			"Recording",
			`<div class="still"><p class="stage-note">This recording has nothing to show yet.</p></div>`,
		);
	}
	return view(
		"Recording",
		`<div class="still" id="recording" data-session="${escape(id)}" data-project="${escape(project ?? "")}" data-blocks="${escape(JSON.stringify(blocks))}"${asked.at === null ? "" : ` data-at="${asked.at}"`}${asked.page === null ? "" : ` data-page="${escape(asked.page)}"`}><div id="stage"></div><p class="stage-note" id="stage-note">Rebuilding the page as the visitor saw it…<noscript> It needs JavaScript.</noscript></p></div>`,
		200,
		"still",
	);
}

/** `GET /recordings/{id}?preview=1`: its most telling moment, at the size of the frame it is in (`player/preview.ts`). */
const previewPage = (id: string, project: string | null, blocks: number): Response =>
	view(
		"Recording",
		`<div class="still preview" id="recording" data-session="${escape(id)}" data-project="${escape(project ?? "")}" data-blocks="${blocks}"><div id="stage"></div></div>`,
		200,
		"preview",
	);

/** A blob key, as the API takes them. */
const BLOB_KEY = /^\d{1,9}$/;

/**
 * `GET /recordings/{id}/snapshots?start_blob_key=…&end_blob_key=…`,
 * `…/timeline` and `…/cloudflare`: the player's calls, from the page itself, passed to the API
 * as the person. Blocks go on as the API stores them, each gzip behind its
 * length (`decompress=false`), streamed: the browser inflates them.
 */
async function recordingData(
	request: Request,
	env: Env,
	auth: Auth,
	id: string,
	project: string | null,
	what: "snapshots" | "timeline" | "cloudflare",
): Promise<Response> {
	// The page's own fetches: another site's page may not read them, or have them read for it.
	const site = request.headers.get("sec-fetch-site");
	if (site !== null && site !== "same-origin" && site !== "none") {
		return reply({ detail: "a recording's data is fetched by its own page" }, 403);
	}
	const seen = await viewer(request, env, auth, project, "", true);
	if ("refused" in seen) return seen.refused;
	let path = `/v0/recordings/${id}/${what === "cloudflare" ? "cloudflare" : "timeline"}`;
	if (what === "snapshots") {
		const url = new URL(request.url);
		const from = url.searchParams.get("start_blob_key") ?? "";
		const to = url.searchParams.get("end_blob_key") ?? "";
		if (!BLOB_KEY.test(from) || !BLOB_KEY.test(to)) {
			return reply({ detail: "name the blocks: `start_blob_key` and `end_blob_key`" }, 400);
		}
		path = `/v0/recordings/${id}/snapshots?${new URLSearchParams({
			source: "blob_v2",
			start_blob_key: from,
			end_blob_key: to,
			decompress: "false",
		})}`;
	}
	const token = await recordingsToken(env, auth, seen.user);
	const answer = await askApi(env, token, project, path);
	return new Response(answer.body, {
		status: answer.status,
		headers: {
			"content-type": answer.headers.get("content-type") ?? "application/octet-stream",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
			"cross-origin-resource-policy": "same-origin",
		},
	});
}

/** A row of the recordings question's answer, so far as the list shows it. */
interface Row extends Summary {
	id: string;
}

/** `GET /recordings?project=…&window=…`: the project's recordings, newest first. */
async function list(
	request: Request,
	env: Env,
	auth: Auth,
	project: string | null,
): Promise<Response> {
	const url = new URL(request.url);
	const seen = await viewer(
		request,
		env,
		auth,
		project,
		withProject("/recordings", project),
		false,
	);
	if ("refused" in seen) return seen.refused;
	const asked = url.searchParams.get("window") ?? "";
	const window = Object.hasOwn(WINDOWS, asked) ? asked : "7d";
	const [, windowPhrase] = WINDOWS[window] as readonly [string, string];
	const cursor = url.searchParams.get("cursor");
	const token = await recordingsToken(env, auth, seen.user);
	const answer = await askApi(env, token, project, "/v0/query", {
		method: "POST",
		headers: { "content-type": "application/json" },
		body: JSON.stringify({
			kind: "recordings",
			window: { from: `-${window}` },
			limit: PAGE_SIZE,
			...(cursor ? { cursor } : {}),
		}),
	});
	const linkTo = (query: Record<string, string>) =>
		`/recordings?${new URLSearchParams({ ...(project ? { project } : {}), ...query })}`;
	const windows = Object.entries(WINDOWS)
		.map(
			([key, [label]]) =>
				`<a href="${escape(linkTo({ window: key }))}"${key === window ? ` aria-current="page"` : ""}>${label}</a>`,
		)
		.join("");
	const where = project ? ` in the project “${escape(project)}”` : "";
	const top = `<h1>Recordings</h1><p class="lead">Sessions recorded${where}, newest first.</p><nav class="windows" aria-label="When">${windows}</nav>`;
	const signedIn = `<p class="muted">Signed in as ${escape(seen.user.name)}.</p>`;
	if (answer.status !== 200) {
		const refused = answer.status === 401 || answer.status === 403;
		return view(
			"Recordings",
			`${top}<p>${refused ? "The API refused the list: " : "The list cannot be shown: "}${escape(await detailOf(answer))}</p>${signedIn}`,
			refused ? 403 : answer.status === 400 ? 400 : 502,
		);
	}
	const body = (await answer.json()) as {
		results?: { recordings?: Row[]; next_cursor?: string | null };
		error?: { detail?: string };
	};
	const rows = body.results?.recordings ?? [];
	if (body.error) {
		return view(
			"Recordings",
			`${top}<p>The list stopped part way: ${escape(body.error.detail ?? "the API failed")}</p>${signedIn}`,
			502,
		);
	}
	const cells = rows
		.map((row) => {
			const started = row.start_time ? when(row.start_time) : "";
			const watch = withProject(`/recordings/${encodeURIComponent(row.id)}`, project);
			return `<tr><td><time datetime="${escape(row.start_time ?? "")}">${escape(started)}</time></td><td class="number">${lasted(row.recording_duration ?? 0)}${row.ongoing ? ' <small class="muted">recording</small>' : ""}</td><td class="page">${escape(row.start_url ?? "")}</td><td class="number">${(row.console_error_count ?? 0).toLocaleString("en")}</td><td><a href="${escape(watch)}">Watch<span class="visually-hidden"> the recording started ${escape(started)}</span></a></td></tr>`;
		})
		.join("");
	const next = body.results?.next_cursor
		? `<p><a href="${escape(linkTo({ window, cursor: body.results.next_cursor }))}">Older recordings</a></p>`
		: "";
	return view(
		"Recordings",
		`${top}${
			rows.length === 0
				? `<p>No recordings ${windowPhrase}${cursor ? " past these" : ""}.</p>`
				: `<table class="recordings"><caption class="visually-hidden">Recordings ${windowPhrase}${cursor ? ", continued" : ""}</caption><thead><tr><th scope="col">Started</th><th scope="col">Length</th><th scope="col">First page</th><th scope="col">Console errors</th><th scope="col"><span class="visually-hidden">Watch</span></th></tr></thead><tbody>${cells}</tbody></table>`
		}${next}${signedIn}`,
	);
}
