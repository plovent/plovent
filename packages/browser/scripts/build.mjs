/*
 * Builds @plovent/browser into dist/:
 *
 *   index/core/analytics/web .mjs   ES modules; the Capture V1 delivery code is
 *                                   in what `index` and `analytics` import with
 *                                   themselves, never a chunk imported later
 *                                   (src/automatic-analytics.ts says why)
 *   index/core/analytics/web .cjs   CommonJS, one file each
 *   replay .mjs/.cjs                session replay; in ESM its recorder, with
 *                                   rrweb, is a chunk it imports only when a
 *                                   session is recorded, and each of the
 *                                   recorder's optional parts (console logs,
 *                                   network capture, JSON-LD, trigger groups,
 *                                   fflate) a chunk it imports only when a
 *                                   recording uses it (src/replay/parts.ts)
 *   errors .mjs/.cjs                exception capture: uncaught errors and
 *                                   rejections, with their chunk ids and
 *                                   release; in ESM its processing, with the
 *                                   stack parsers, a chunk it imports when the
 *                                   page is idle or on the first exception
 *   flags .mjs/.cjs                 feature flags from `/flags` v3, and
 *                                   `fetchFlags` for a server rendering a page;
 *                                   in ESM what asks `/flags` and refreshes
 *                                   is a chunk it imports only once the page
 *                                   must ask, which a page its server
 *                                   evaluated flags for may never do; and
 *                                   what keeps the page's links and address
 *                                   carrying a router's routes (`plv_rt`) a
 *                                   chunk it imports only once a visit
 *                                   carries some
 *   autocapture .mjs/.cjs           clicks, changes and submits as `$autocapture`,
 *                                   and rage clicks; in ESM what captures is a
 *                                   chunk it imports once the project lets it
 *   heatmaps .mjs/.cjs              click, rage click, dead click and mouse
 *                                   points as `$$heatmap`; in ESM its collector
 *                                   a chunk it imports once heatmaps are on
 *   dead-clicks .mjs/.cjs           `$dead_click` and `$dead_swipe`; in ESM its
 *                                   detector a chunk it imports once they are on,
 *                                   which heatmaps import too, and share
 *   tracing .mjs/.cjs               the visitor's ids on the page's own requests,
 *                                   for the site's server (`@plovent/worker`)
 *   cookie .mjs/.cjs                the identity cookie, and its reading for a
 *                                   server rendering a page
 *   consent .mjs/.cjs               `<plovent-consent>`, the consent banner, which
 *                                   the core's `consentBanner` imports only when
 *                                   a visitor must be asked or opens their choices
 *   privacy .mjs/.cjs               the deployment's privacy notice, fetched and
 *                                   rendered for a page, on a server too
 *   page-view .mjs/.cjs             a page view's properties from its request,
 *                                   for a server that records page views itself
 *                                   (`@plovent/worker`'s `pageviews`)
 *   beacon .mjs/.cjs                a page's views reported to that server, and
 *                                   nothing else, in under a kilobyte
 *   on-demand .mjs/.cjs             `sessionReplay`, whose entry is a chunk loaded
 *                                   only where the project records sessions
 *   tools .mjs/.cjs                 the site's tools for AI agents (`list_pages`,
 *                                   `get_page`, its forms) registered with the
 *                                   page's WebMCP where the browser has it, and
 *                                   their definitions, which `@plovent/worker`
 *                                   serves over MCP too
 *   exposures .mjs/.cjs             experiment exposures handed to the site's
 *                                   own hook and other tools, once a visitor
 *                                   and variant, held until consent permits;
 *                                   and `exposures-<tool>` .mjs/.cjs, each
 *                                   tool's recipe (Tag Manager, GA4, Segment,
 *                                   Statsig, Amplitude, Heap, Adobe), a few
 *                                   hundred bytes, imported only by a site
 *                                   that forwards to it
 *   plovent-beacon.min.js           the beacon as a page's own <script> tag
 *                                   (src/beacon-tag.ts), reporting beside itself
 *                                   with its tag's `data-token`
 *   beacon-script .mjs/.cjs         that script as text, `beaconScript`, for a
 *                                   server to serve (the deployment's
 *                                   `/posthog/beacon.js`)
 *   plovent-browser.min.js          one minified script for a <script> tag,
 *                                   which sets `window.plovent` (src/script.ts):
 *                                   the client, and `errors`, `flags`,
 *                                   `sessionReplay`, `autocapture`, `heatmaps`,
 *                                   `deadClicks`, `tracingHeaders`,
 *                                   `identityCookie` and `consentBanner`, each of
 *                                   which imports its
 *                                   module from beside the script when a page
 *                                   installs it, and they their own lazy parts
 *                                   from beside themselves in turn:
 *   plovent-*.min.mjs               those modules, each one minified (BESIDE)
 *   *.d.ts                          types, from tsc
 *
 * @posthog/browser builds with rslib, one output file per source file; esbuild
 * is what the rest of this repo already uses.
 */

import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import * as esbuild from "esbuild";
import { privateNames } from "./private-names.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST = path.join(ROOT, "dist");
const { version } = JSON.parse(readFileSync(path.join(ROOT, "package.json"), "utf8"));

const entryPoints = {
	index: "src/index.ts",
	core: "src/core.ts",
	analytics: "src/analytics.ts",
	web: "src/web/web.ts",
	// Session replay: the entry is small, and its recorder, rrweb with it, a
	// chunk of its own that the entry imports only when a session is recorded.
	replay: "src/replay/index.ts",
	// Exception capture, and feature flags: each its own entry, so a page pays
	// only for what it installs.
	errors: "src/errors/index.ts",
	flags: "src/flags/index.ts",
	// Autocapture, heatmaps and dead clicks: each entry small, what it does a chunk it imports
	// only once it is on.
	autocapture: "src/autocapture/index.ts",
	heatmaps: "src/heatmaps/index.ts",
	"dead-clicks": "src/dead-clicks/index.ts",
	// The visitor's ids for the site's own server: on its requests, and in a cookie.
	tracing: "src/tracing/index.ts",
	cookie: "src/cookie/index.ts",
	// The consent banner, loaded only where a visitor is asked; and the privacy notice.
	consent: "src/consent-ui/index.ts",
	privacy: "src/privacy/index.ts",
	// A page view's properties from its request, for a server that records page views itself;
	// and the beacon that reports a page's views to it, for a page that runs nothing else.
	"page-view": "src/web/request-context.ts",
	beacon: "src/beacon.ts",
	// Extensions whose entries load only once the project turns them on: replay's.
	"on-demand": "src/on-demand.ts",
	// The site's tools for AI agents, registered with the page's WebMCP where the browser has it;
	// their definitions, which the site's Worker serves over MCP too.
	tools: "src/tools/index.ts",
	// Experiment exposures handed to the site's other tools, and each tool's recipe, imported
	// only by a site that forwards to it.
	exposures: "src/exposures/index.ts",
	"exposures-gtm": "src/exposures/gtm.ts",
	"exposures-ga4": "src/exposures/ga4.ts",
	"exposures-segment": "src/exposures/segment.ts",
	"exposures-statsig": "src/exposures/statsig.ts",
	"exposures-amplitude": "src/exposures/amplitude.ts",
	"exposures-heap": "src/exposures/heap.ts",
	"exposures-adobe": "src/exposures/adobe.ts",
};
const shared = {
	absWorkingDir: ROOT,
	bundle: true,
	platform: "browser",
	target: "es2022",
	define: { __PLOVENT_BROWSER_VERSION__: JSON.stringify(version) },
	logLevel: "warning",
};

/*
 * The classes' private members, their names shortened (esbuild's
 * mangleProps, private-names.mjs): the client's `_admitCapture`s and
 * `_observeConsent`s were a sixth of it. One cache across every build here,
 * so a name is shortened alike in each.
 */
const mangleProps = new RegExp(
	`^(?:${(
		await privateNames(ROOT, esbuild, {
			...shared,
			entryPoints,
			outdir: DIST,
			format: "esm",
			splitting: true,
		})
	).join("|")})$`,
);
let mangleCache = {};
/** An esbuild build, its private names shortened as every other build's are. */
const build = async (options) => {
	const result = await esbuild.build({ ...shared, ...options, mangleProps, mangleCache });
	mangleCache = result.mangleCache ?? mangleCache;
	return result;
};

rmSync(DIST, { recursive: true, force: true });

await build({
	entryPoints,
	outdir: DIST,
	format: "esm",
	splitting: true,
	outExtension: { ".js": ".mjs" },
	chunkNames: "chunks/[name]-[hash]",
});
await build({
	entryPoints,
	outdir: DIST,
	format: "cjs",
	outExtension: { ".js": ".cjs" },
});
// The one-script build: the script, and the modules beside it that its extensions, and theirs,
// import dynamically. A classic script's `import()` resolves against the script's own URL, and a
// module's against its own, so each loads from wherever the script did.
const BESIDE = {
	"src/errors/index.ts": "plovent-errors.min.mjs",
	"src/errors/processing.ts": "plovent-errors-processing.min.mjs",
	"src/flags/index.ts": "plovent-flags.min.mjs",
	"src/flags/links-follow.ts": "plovent-flags-links.min.mjs",
	"src/replay/index.ts": "plovent-replay.min.mjs",
	"src/replay/recorder.ts": "plovent-recorder.min.mjs",
	"src/replay/console-capture.ts": "plovent-replay-console.min.mjs",
	"src/replay/network-capture.ts": "plovent-replay-network.min.mjs",
	"src/replay/json-ld.ts": "plovent-replay-json-ld.min.mjs",
	"src/replay/trigger-groups.ts": "plovent-replay-trigger-groups.min.mjs",
	"src/replay/fflate-gzip.ts": "plovent-replay-gzip.min.mjs",
	"src/autocapture/index.ts": "plovent-autocapture.min.mjs",
	"src/autocapture/capture.ts": "plovent-autocapture-capture.min.mjs",
	"src/heatmaps/index.ts": "plovent-heatmaps.min.mjs",
	"src/heatmaps/collector.ts": "plovent-heatmaps-collector.min.mjs",
	"src/dead-clicks/index.ts": "plovent-dead-clicks.min.mjs",
	"src/dead-clicks/detector.ts": "plovent-dead-clicks-detector.min.mjs",
	"src/tracing/index.ts": "plovent-tracing.min.mjs",
	"src/cookie/index.ts": "plovent-cookie.min.mjs",
	"src/consent-ui/index.ts": "plovent-consent.min.mjs",
};
/** A dynamic import of one of BESIDE's sources: the module beside, never bundled in. */
const besideTheScript = {
	name: "beside-the-script",
	setup(build) {
		build.onResolve({ filter: /^\./ }, (args) => {
			if (args.kind !== "dynamic-import") {
				return undefined;
			}
			const source = path
				.relative(ROOT, path.resolve(args.resolveDir, args.path))
				.split(path.sep)
				.join("/");
			const file = BESIDE[source];
			return file ? { path: `./${file}`, external: true } : undefined;
		});
	},
};
await build({
	entryPoints: [path.join(ROOT, "src", "script.ts")],
	outfile: path.join(DIST, "plovent-browser.min.js"),
	format: "iife",
	globalName: "plovent",
	minify: true,
	plugins: [besideTheScript],
});
// The beacon as a page's own script tag; and as text, for the deployment to serve it.
await build({
	entryPoints: [path.join(ROOT, "src", "beacon-tag.ts")],
	outfile: path.join(DIST, "plovent-beacon.min.js"),
	format: "iife",
	minify: true,
});
const beaconTag = JSON.stringify(
	readFileSync(path.join(DIST, "plovent-beacon.min.js"), "utf8").trim(),
);
writeFileSync(path.join(DIST, "beacon-script.mjs"), `export const beaconScript = ${beaconTag};\n`);
writeFileSync(
	path.join(DIST, "beacon-script.cjs"),
	`"use strict";\nexports.beaconScript = ${beaconTag};\n`,
);
writeFileSync(
	path.join(DIST, "beacon-script.d.ts"),
	"/** The beacon as a page's own script tag, `plovent-beacon.min.js`: for a server to serve. */\nexport declare const beaconScript: string;\n",
);
for (const [source, file] of Object.entries(BESIDE)) {
	await build({
		entryPoints: [path.join(ROOT, source)],
		outfile: path.join(DIST, file),
		format: "esm",
		minify: true,
		plugins: [besideTheScript],
	});
}

// The workspace's TypeScript, wherever pnpm put it.
execFileSync("pnpm", ["exec", "tsc", "-p", "tsconfig.build.json"], { cwd: ROOT, stdio: "inherit" });

const size = (file) => {
	const bytes = readFileSync(path.join(DIST, file));
	return `${file}: ${statSync(path.join(DIST, file)).size} bytes, ${gzipSync(bytes).length} gzipped`;
};
console.log(`Built @plovent/browser ${version}`);
// The one script, and the modules beside it, each loaded only when a page installs or uses it.
for (const file of ["plovent-browser.min.js", "plovent-beacon.min.js", ...Object.values(BESIDE)]) {
	console.log(`  ${size(file)}`);
}
// The ES modules' entries, and the chunks they import dynamically: the recorder and its parts,
// exception processing, and what autocapture, heatmaps and dead clicks do. Event delivery is none
// of them: `index` imports it with itself.
for (const entry of [
	"index.mjs",
	"replay.mjs",
	"errors.mjs",
	"flags.mjs",
	"autocapture.mjs",
	"heatmaps.mjs",
	"dead-clicks.mjs",
	"tracing.mjs",
	"cookie.mjs",
	"consent.mjs",
	"privacy.mjs",
	"exposures.mjs",
	"tools.mjs",
	...["gtm", "ga4", "segment", "statsig", "amplitude", "heap", "adobe"].map(
		(tool) => `exposures-${tool}.mjs`,
	),
]) {
	console.log(`  ${size(entry)}`);
}
for (const chunk of readdirSync(path.join(DIST, "chunks")).filter((name) =>
	/^(links-follow|recorder|console-capture|network-capture|json-ld|trigger-groups|fflate-gzip|processing|capture|collector|detector)-/.test(
		name,
	),
)) {
	console.log(`  ${size(`chunks/${chunk}`)}`);
}
