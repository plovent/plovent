// The landing page's comparison and FAQ, as plain data.
//
// Plovent's cells are checked against this repository (README.md,
// COMPATIBILITY.md, ROADMAP.md, DESIGN.md, API.md, the site's docs); a
// Plovent "yes" means built and offered by default (API.md §3.12), not yet
// validated in production (README.md, line 5). The rivals' cells come from
// their own pricing and docs pages, read 2026-10-23. Every cell is traced in
// SOURCES, keyed "<feature> / <rival>". A rival's "no" means the feature isn't
// on its pricing or docs pages, not that it can't be done some other way. A
// row whose cells could not all be sourced was left out. Plovent Hosted isn't
// built: its product cells are the self-deployed build's, which it would run,
// and what isn't decided yet (price, region, export) says so.

export const RIVALS = [
	"Plovent",
	"Plovent Hosted",
	"PostHog",
	"Amplitude",
	"Mixpanel",
	"Heap",
] as const;

export type Rival = (typeof RIVALS)[number];

/** `text` is at most four words. */
export type Cell = { mark: "yes" | "partial" | "no" | "paid" | "soon"; text?: string };

export type Row = { group: string; feature: string; cells: Record<Rival, Cell>; note?: string };

/** When the rivals' pages were read. */
export const READ = "2026-10-23";
const READ_ON = `read ${READ}`;

export const ROWS: ReadonlyArray<Row> = [
	// Where your data lives
	{
		group: "Where your data lives",
		feature: "Events stored in your own cloud account",
		cells: {
			Plovent: { mark: "yes", text: "your R2 bucket" },
			"Plovent Hosted": { mark: "no", text: "in Plovent's account" },
			PostHog: { mark: "partial", text: "hobby deploy, unsupported" },
			Amplitude: { mark: "no" },
			Mixpanel: { mark: "no", text: "copied into Mixpanel" },
			Heap: { mark: "no", text: "via Heap Connect" },
		},
		note: "PostHog's self-hosted build is officially unsupported; its Cloud keeps events on PostHog's servers. Amplitude's warehouse-native mode, generally available in 2024, is no longer on its pricing page and its docs page now redirects to the general data docs (checked 2026-10-23).",
	},
	{
		group: "Where your data lives",
		feature: "Raw events in your storage, open format",
		cells: {
			Plovent: { mark: "yes", text: "Iceberg tables" },
			"Plovent Hosted": { mark: "soon", text: "not decided" },
			PostHog: { mark: "paid", text: "Parquet export, per row" },
			Amplitude: { mark: "yes", text: "hourly JSON export" },
			Mixpanel: { mark: "paid", text: "JSON export add-on" },
			Heap: { mark: "paid", text: "Avro export add-on" },
		},
		note: "Plovent's tables are the store itself, read by any Iceberg engine. The others export a copy: PostHog's first 1M rows a month are free; Mixpanel's Data Pipelines are a Growth or Enterprise add-on; Heap Connect is a Pro add-on, included with Premier.",
	},
	{
		group: "Where your data lives",
		feature: "Region of your choice",
		cells: {
			Plovent: { mark: "partial", text: "hinted, not guaranteed" },
			"Plovent Hosted": { mark: "soon", text: "not decided" },
			PostHog: { mark: "yes", text: "US or EU" },
			Amplitude: { mark: "yes", text: "US or EU" },
			Mixpanel: { mark: "yes", text: "US, EU, India" },
			Heap: { mark: "paid", text: "US or EU, Premier" },
		},
		note: "Plovent's tables can only be location-hinted (six Cloudflare regions, best effort); its Durable Objects can be pinned to the EU, US or FedRAMP jurisdiction. Mixpanel's India region is by request.",
	},

	// Product
	{
		group: "Product",
		feature: "Web analytics",
		cells: {
			Plovent: { mark: "yes" },
			"Plovent Hosted": { mark: "yes" },
			PostHog: { mark: "yes" },
			Amplitude: { mark: "yes" },
			Mixpanel: { mark: "yes", text: "board template" },
			Heap: { mark: "yes", text: "acquisition analysis" },
		},
	},
	{
		group: "Product",
		feature: "Funnels and retention",
		cells: {
			Plovent: { mark: "yes" },
			"Plovent Hosted": { mark: "yes" },
			PostHog: { mark: "yes" },
			Amplitude: { mark: "yes" },
			Mixpanel: { mark: "yes" },
			Heap: { mark: "yes" },
		},
	},
	{
		group: "Product",
		feature: "Session replay",
		cells: {
			Plovent: { mark: "partial", text: "web only" },
			"Plovent Hosted": { mark: "partial", text: "web only" },
			PostHog: { mark: "yes", text: "web and mobile" },
			Amplitude: { mark: "yes", text: "web and mobile" },
			Mixpanel: { mark: "yes", text: "web and mobile" },
			Heap: { mark: "paid", text: "add-on, Pro+" },
		},
		note: "Plovent records web replay with its own client and posthog-js; PostHog's iOS and Android replay uploads are accepted but those SDKs are not recorded running.",
	},
	{
		group: "Product",
		feature: "Error tracking with source maps",
		cells: {
			Plovent: { mark: "yes", text: "tied to releases" },
			"Plovent Hosted": { mark: "yes", text: "tied to releases" },
			PostHog: { mark: "yes" },
			Amplitude: { mark: "partial", text: "errors in replay" },
			Mixpanel: { mark: "partial", text: "errors in replay" },
			Heap: { mark: "paid", text: "add-on, Pro+" },
		},
		note: "Amplitude, Mixpanel and Heap show JavaScript errors beside a session; none documents grouping them into issues or resolving source maps.",
	},
	{
		group: "Product",
		feature: "Feature flags",
		cells: {
			Plovent: { mark: "yes" },
			"Plovent Hosted": { mark: "yes" },
			PostHog: { mark: "yes" },
			Amplitude: { mark: "yes" },
			Mixpanel: { mark: "yes" },
			Heap: { mark: "no", text: "via LaunchDarkly" },
		},
	},
	{
		group: "Product",
		feature: "A/B experiments",
		cells: {
			Plovent: { mark: "yes" },
			"Plovent Hosted": { mark: "yes" },
			PostHog: { mark: "yes" },
			Amplitude: { mark: "paid", text: "results on Growth+" },
			Mixpanel: { mark: "yes" },
			Heap: { mark: "partial", text: "analysis only" },
		},
		note: "Amplitude's Free and Plus plans run one experiment of each kind, without A/B/n results. Heap analyses tests run by Optimizely, VWO and others.",
	},
	{
		group: "Product",
		feature: "MCP server that changes flags",
		cells: {
			Plovent: { mark: "yes", text: "within project limits" },
			"Plovent Hosted": { mark: "yes", text: "within project limits" },
			PostHog: { mark: "yes" },
			Amplitude: { mark: "yes" },
			Mixpanel: { mark: "yes", text: "writes in beta" },
			Heap: { mark: "partial", text: "read-only, early access" },
		},
		note: "Plovent's agent widens a flag or experiment by steps of 1, 5, 10, 25 and 50%, 30 minutes apart, never past half on its own; guardrails roll it back. PostHog, Amplitude and Mixpanel gate writes by role or setting.",
	},
	{
		group: "Product",
		feature: "Cookieless counting before consent",
		cells: {
			Plovent: { mark: "yes", text: "by default" },
			"Plovent Hosted": { mark: "yes", text: "by default" },
			PostHog: { mark: "partial", text: "opt-in mode" },
			Amplitude: { mark: "no" },
			Mixpanel: { mark: "no" },
			Heap: { mark: "no", text: "first-party cookies" },
		},
		note: "Plovent asks only where the visitor's country requires consent and counts by a daily salted hash until a yes. PostHog's cookieless_mode counts always, or only after a no; on_reject captures nothing until an answer. Contentsquare, not Heap, offers cookieless analytics on Enterprise.",
	},
	{
		group: "Product",
		feature: "Native mobile SDKs",
		cells: {
			Plovent: { mark: "partial", text: "PostHog's, not recorded" },
			"Plovent Hosted": { mark: "partial", text: "PostHog's, not recorded" },
			PostHog: { mark: "yes" },
			Amplitude: { mark: "yes" },
			Mixpanel: { mark: "yes" },
			Heap: { mark: "yes" },
		},
		note: "Plovent's own clients are for the browser and the Worker. PostHog's mobile SDKs send the same batches, so they are supported rather than promised (COMPATIBILITY.md).",
	},

	// Operations
	{
		group: "Operations",
		feature: "Generally available",
		cells: {
			Plovent: { mark: "partial", text: "in development" },
			"Plovent Hosted": { mark: "soon", text: "beta, coming soon" },
			PostHog: { mark: "yes" },
			Amplitude: { mark: "yes" },
			Mixpanel: { mark: "yes" },
			Heap: { mark: "yes" },
		},
		note: "Plovent's backend is substantial; complete UI workflows and production validation are the current focus, and its repository is not public yet.",
	},
	{
		group: "Operations",
		feature: "Billed by your cloud, not per event",
		cells: {
			Plovent: { mark: "yes", text: "your Cloudflare bill" },
			"Plovent Hosted": { mark: "no", text: "per event, beta estimate" },
			PostHog: { mark: "no", text: "per event, per product" },
			Amplitude: { mark: "no", text: "per event" },
			Mixpanel: { mark: "no", text: "per event" },
			Heap: { mark: "no", text: "per session" },
		},
		note: "Plovent's cost model, not a bill: about $25 to $70 a month at 100M events, by how far back questions look (DESIGN.md §5). The others' prices include hosting, operations and support.",
	},
	{
		group: "Operations",
		feature: "Free tier",
		cells: {
			Plovent: { mark: "partial", text: "Workers Paid, $5/mo" },
			"Plovent Hosted": { mark: "soon", text: "from $49/mo, beta estimate" },
			PostHog: { mark: "yes", text: "1M events/mo" },
			Amplitude: { mark: "yes", text: "2M events/mo" },
			Mixpanel: { mark: "yes", text: "1M events/mo" },
			Heap: { mark: "yes", text: "10k sessions/mo" },
		},
		note: "Plovent costs nothing to use, but the Cloudflare account it runs on needs Workers Paid for Pipelines and Containers.",
	},
];

export const SOURCES: Record<string, string[]> = {
	// Events stored in your own cloud account
	"Events stored in your own cloud account / Plovent": [
		"README.md#what-makes-it-different (line 27)",
		"apps/site/content/docs/deploy.mdx#what-it-is (line 11)",
	],
	"Events stored in your own cloud account / PostHog": [
		`https://posthog.com/docs/privacy/data-storage (${READ_ON})`,
		`https://posthog.com/docs/self-host/open-source/disclaimer (${READ_ON})`,
	],
	"Events stored in your own cloud account / Amplitude": [
		`https://amplitude.com/pricing (${READ_ON}; not listed)`,
		`https://amplitude.com/docs/data/warehouse-native/overview (${READ_ON}; redirects to the data docs)`,
		`https://amplitude.com/releases/warehouse-native-ga (2024 GA, ${READ_ON})`,
	],
	"Events stored in your own cloud account / Mixpanel": [
		`https://docs.mixpanel.com/docs/tracking-methods/warehouse-connectors (${READ_ON})`,
	],
	"Events stored in your own cloud account / Heap": [
		`https://help.heap.io/hc/en-us/articles/37271907624337-S3-Integration (${READ_ON})`,
		`https://help.heap.io/hc/en-us/articles/37271931887377-Snowflake-Integration (${READ_ON})`,
	],

	// Raw events in your storage, open format
	"Raw events in your storage, open format / Plovent": [
		"apps/site/content/docs/deploy.mdx#what-it-is (line 11)",
		"README.md#what-makes-it-different (line 27)",
	],
	"Raw events in your storage, open format / PostHog": [
		`https://posthog.com/docs/cdp/batch-exports/s3 (${READ_ON})`,
		`https://posthog.com/pricing (${READ_ON})`,
	],
	"Raw events in your storage, open format / Amplitude": [
		`https://amplitude.com/docs/data/destination-catalog/amazon-s3 (${READ_ON})`,
		`https://amplitude.com/docs/data/destination-catalog (${READ_ON})`,
		`https://amplitude.com/pricing (${READ_ON})`,
	],
	"Raw events in your storage, open format / Mixpanel": [
		`https://docs.mixpanel.com/docs/data-pipelines (${READ_ON})`,
	],
	"Raw events in your storage, open format / Heap": [
		`https://help.heap.io/hc/en-us/articles/37271907624337-S3-Integration (${READ_ON})`,
		`https://www.heap.io/pricing (${READ_ON})`,
	],

	// Region of your choice
	"Region of your choice / Plovent": [
		'README.md#deploy-your-own, "Where the data is kept" (line 312)',
		"DESIGN.md §8, risk 8",
	],
	"Region of your choice / PostHog": [
		`https://posthog.com/docs/privacy/gdpr-compliance (${READ_ON})`,
		`https://posthog.com/pricing (${READ_ON})`,
	],
	"Region of your choice / Amplitude": [
		`https://amplitude.com/security-and-privacy (${READ_ON})`,
		`https://amplitude.com/pricing (${READ_ON})`,
	],
	"Region of your choice / Mixpanel": [
		`https://docs.mixpanel.com/docs/privacy/eu-residency (${READ_ON})`,
		`https://docs.mixpanel.com/docs/privacy/in-residency (${READ_ON})`,
	],
	"Region of your choice / Heap": [
		`https://developers.heap.io/docs/web (${READ_ON})`,
		`https://www.heap.io/pricing (${READ_ON})`,
	],

	// Web analytics
	"Web analytics / Plovent": [
		"API.md §5.12, §5.13",
		"API.md §3.12 (in the loop)",
		"ROADMAP.md, Refocus 2026-10-08 (line 28)",
	],
	"Web analytics / PostHog": [
		`https://posthog.com/docs/web-analytics (${READ_ON})`,
		`https://posthog.com/pricing (${READ_ON})`,
	],
	"Web analytics / Amplitude": [
		`https://amplitude.com/web-analytics (${READ_ON})`,
		`https://amplitude.com/pricing (${READ_ON})`,
	],
	"Web analytics / Mixpanel": [
		`https://mixpanel.com/platform/web-analytics/ (${READ_ON})`,
		`https://docs.mixpanel.com/guides/board-templates (${READ_ON})`,
	],
	"Web analytics / Heap": [
		`https://help.heap.io/hc/en-us/articles/37271945442705-Acquisition-analysis-overview (${READ_ON})`,
	],

	// Funnels and retention
	"Funnels and retention / Plovent": ["API.md §5.4 (funnel), §5.5 (retention)"],
	"Funnels and retention / PostHog": [
		`https://posthog.com/docs/product-analytics/funnels (${READ_ON})`,
		`https://posthog.com/docs/product-analytics/retention (${READ_ON})`,
	],
	"Funnels and retention / Amplitude": [
		`https://amplitude.com/docs/analytics/charts/funnel-analysis/funnel-analysis-build (${READ_ON})`,
		`https://amplitude.com/docs/analytics/charts/retention-analysis/retention-analysis-build (${READ_ON})`,
	],
	"Funnels and retention / Mixpanel": [
		`https://docs.mixpanel.com/docs/reports/funnels/funnels-overview (${READ_ON})`,
		`https://docs.mixpanel.com/docs/reports/retention (${READ_ON})`,
	],
	"Funnels and retention / Heap": [
		`https://help.heap.io/hc/en-us/articles/37271972717073-Funnel-analysis-overview (${READ_ON})`,
		`https://help.heap.io/hc/en-us/articles/37271980341009-Retention-analysis-overview (${READ_ON})`,
	],

	// Session replay
	"Session replay / Plovent": [
		'COMPATIBILITY.md#features, "Session replay"',
		"API.md §5.8",
		"ROADMAP.md, Refocus 2026-10-08 (line 28: web replay)",
	],
	"Session replay / PostHog": [
		`https://posthog.com/docs/session-replay/mobile (${READ_ON})`,
		`https://posthog.com/pricing (${READ_ON})`,
	],
	"Session replay / Amplitude": [
		`https://amplitude.com/docs/session-replay/overview (${READ_ON})`,
		`https://amplitude.com/pricing (${READ_ON})`,
	],
	"Session replay / Mixpanel": [
		`https://docs.mixpanel.com/docs/session-replay (${READ_ON})`,
		`https://mixpanel.com/pricing/ (${READ_ON})`,
	],
	"Session replay / Heap": [
		`https://help.heap.io/hc/en-us/articles/37271885924369-Experience-Analytics-Extension-setup-guide (${READ_ON})`,
		`https://www.heap.io/pricing (${READ_ON})`,
	],

	// Error tracking with source maps
	"Error tracking with source maps / Plovent": [
		"API.md §5.22",
		"apps/site/content/docs/install.mdx (line 15)",
		"README.md#repo-layout, packages/error-tracking and packages/vite",
	],
	"Error tracking with source maps / PostHog": [
		`https://posthog.com/docs/error-tracking/issues-and-exceptions (${READ_ON})`,
		`https://posthog.com/docs/error-tracking/upload-source-maps (${READ_ON})`,
	],
	"Error tracking with source maps / Amplitude": [
		`https://amplitude.com/docs/session-replay/inspect-replay-errors (${READ_ON})`,
	],
	"Error tracking with source maps / Mixpanel": [
		`https://docs.mixpanel.com/changelogs (2026-04-20 entry, ${READ_ON})`,
	],
	"Error tracking with source maps / Heap": [
		`https://help.heap.io/hc/en-us/articles/37271927987729-Error-events-in-session-replay (${READ_ON})`,
		`https://www.heap.io/pricing (${READ_ON})`,
	],

	// Feature flags
	"Feature flags / Plovent": ['COMPATIBILITY.md#features, "Feature flags"', "FLAGS.md"],
	"Feature flags / PostHog": [`https://posthog.com/docs/feature-flags (${READ_ON})`],
	"Feature flags / Amplitude": [
		`https://amplitude.com/docs/feature-experiment/overview (${READ_ON})`,
		`https://amplitude.com/pricing (${READ_ON})`,
	],
	"Feature flags / Mixpanel": [`https://docs.mixpanel.com/docs/featureflags (${READ_ON})`],
	"Feature flags / Heap": [
		`https://help.heap.io/hc/en-us/articles/42619571644433-LaunchDarkly-integration (${READ_ON})`,
		`https://www.heap.io/pricing (${READ_ON}; no flags listed)`,
	],

	// A/B experiments
	"A/B experiments / Plovent": ['COMPATIBILITY.md#features, "Experiments"', "API.md §5.18, §5.39"],
	"A/B experiments / PostHog": [
		`https://posthog.com/docs/experiments (${READ_ON})`,
		`https://posthog.com/pricing (${READ_ON})`,
	],
	"A/B experiments / Amplitude": [
		`https://amplitude.com/docs/feature-experiment/overview (${READ_ON})`,
		`https://amplitude.com/pricing (${READ_ON})`,
	],
	"A/B experiments / Mixpanel": [`https://docs.mixpanel.com/docs/experiments (${READ_ON})`],
	"A/B experiments / Heap": [
		`https://help.heap.io/hc/en-us/articles/37271956241681-A-B-testing (${READ_ON})`,
	],

	// MCP server that changes flags
	"MCP server that changes flags / Plovent": [
		"README.md#connect-an-agent",
		"apps/site/content/docs/agents.mdx#what-it-may-change",
		"API.md §5.45, §9",
	],
	"MCP server that changes flags / PostHog": [
		`https://posthog.com/docs/model-context-protocol (${READ_ON})`,
		`https://posthog.com/docs/model-context-protocol/tools (${READ_ON})`,
	],
	"MCP server that changes flags / Amplitude": [
		`https://amplitude.com/docs/amplitude-ai/amplitude-mcp (${READ_ON})`,
		`https://amplitude.com/pricing (${READ_ON})`,
	],
	"MCP server that changes flags / Mixpanel": [
		`https://docs.mixpanel.com/docs/mcp (${READ_ON})`,
		`https://docs.mixpanel.com/changelogs (2026-05-12 entry, ${READ_ON})`,
	],
	"MCP server that changes flags / Heap": [
		`https://help.heap.io/hc/en-us/articles/50560292050321-Heap-MCP-overview (${READ_ON})`,
	],

	// Cookieless counting before consent
	"Cookieless counting before consent / Plovent": [
		"packages/browser/README.md#consent-and-privacy",
		"API.md §5.46",
		"apps/site/content/docs/install.mdx (line 15)",
	],
	"Cookieless counting before consent / PostHog": [
		`https://posthog.com/docs/privacy/data-collection (${READ_ON})`,
		`https://posthog.com/docs/libraries/js/config (${READ_ON})`,
	],
	"Cookieless counting before consent / Amplitude": [
		`https://amplitude.com/docs/sdks/analytics/browser/cookies-and-consent-management (${READ_ON})`,
	],
	"Cookieless counting before consent / Mixpanel": [
		`https://docs.mixpanel.com/docs/tracking-methods/sdks/javascript (${READ_ON})`,
		`https://docs.mixpanel.com/docs/quickstart/tips-and-tricks (${READ_ON})`,
	],
	"Cookieless counting before consent / Heap": [
		`https://help.heap.io/hc/en-us/articles/37271939081617-What-cookies-does-Heap-set-and-what-are-they-used-for (${READ_ON})`,
		`https://support.contentsquare.com/hc/en-us/articles/37271806286481-Cookieless-Experience-Analytics (${READ_ON})`,
	],

	// Native mobile SDKs
	"Native mobile SDKs / Plovent": [
		"COMPATIBILITY.md#recorded-sdks (lines 81-85)",
		"apps/site/content/docs/posthog.mdx",
	],
	"Native mobile SDKs / PostHog": [`https://posthog.com/docs/libraries (${READ_ON})`],
	"Native mobile SDKs / Amplitude": [`https://amplitude.com/docs/sdks (${READ_ON})`],
	"Native mobile SDKs / Mixpanel": [
		`https://docs.mixpanel.com/docs/tracking-methods/sdks (${READ_ON})`,
	],
	"Native mobile SDKs / Heap": [
		`https://help.heap.io/hc/en-us/articles/37271989412241-Installation-Guides (${READ_ON})`,
	],

	// Generally available
	"Generally available / Plovent": [
		"README.md (line 5, Status)",
		"apps/site/content/docs/deploy.mdx (line 7)",
	],
	"Generally available / PostHog": [`https://posthog.com/pricing (${READ_ON})`],
	"Generally available / Amplitude": [`https://amplitude.com/pricing (${READ_ON})`],
	"Generally available / Mixpanel": [`https://mixpanel.com/pricing/ (${READ_ON})`],
	"Generally available / Heap": [`https://www.heap.io/pricing (${READ_ON})`],

	// Billed by your cloud, not per event
	"Billed by your cloud, not per event / Plovent": [
		"apps/site/content/docs/deploy.mdx#what-it-is (line 19)",
		"DESIGN.md §5, Fifth result",
	],
	"Billed by your cloud, not per event / PostHog": [`https://posthog.com/pricing (${READ_ON})`],
	"Billed by your cloud, not per event / Amplitude": [`https://amplitude.com/pricing (${READ_ON})`],
	"Billed by your cloud, not per event / Mixpanel": [`https://mixpanel.com/pricing/ (${READ_ON})`],
	"Billed by your cloud, not per event / Heap": [`https://www.heap.io/pricing (${READ_ON})`],

	// Free tier
	"Free tier / Plovent": [
		"apps/site/content/docs/deploy.mdx#what-it-is (line 19)",
		"README.md#deploy-your-own (line 146)",
	],
	"Free tier / PostHog": [`https://posthog.com/pricing (${READ_ON})`],
	"Free tier / Amplitude": [`https://amplitude.com/pricing (${READ_ON})`],
	"Free tier / Mixpanel": [`https://mixpanel.com/pricing/ (${READ_ON})`],
	"Free tier / Heap": [`https://www.heap.io/pricing (${READ_ON})`],
};

export const FAQ: ReadonlyArray<{ q: string; a: string; source: string }> = [
	{
		q: "What does it cost?",
		a: "A self-deployed Plovent is billed on your own Cloudflare account, which needs Workers Paid, $5 a month, because Pipelines and Containers require it. At a few million events a month that is most of the bill; the project's cost model puts 100 million events a month, with a team asking questions all day, at about $25 to $70 a month.",
		source:
			"apps/site/content/docs/deploy.mdx#what-it-is; DESIGN.md#fifth-result-beside-amplitude-and-mixpanel-and-what-the-5-plan-covers",
	},
	{
		q: "Is it ready for production?",
		a: "Not yet. The backend covers a lot; complete UI workflows and production validation are the current focus, and the repository is not public yet.",
		source: "README.md (Status, line 5); apps/site/content/docs/deploy.mdx (line 7)",
	},
	{
		q: "What happens to my data if Plovent goes away?",
		a: "It stays where it is. A deployment is two Workers on your Cloudflare account, and every event lands in your own R2 bucket as Iceberg tables, which any engine that reads Iceberg can query.",
		source: "apps/site/content/docs/deploy.mdx#what-it-is",
	},
	{
		q: "Can I keep using PostHog's SDKs?",
		a: "As a way in, not as a promise of parity: point the SDK's api_host at https://<your deployment>/posthog. What is promised is the SDKs and versions recorded in COMPATIBILITY.md (posthog-js, -node, -python, -go, -ruby, -php, -dotnet and -rs) and the features it marks supported. PostHog's mobile SDKs send the same batches but are not recorded, so they are supported rather than promised.",
		source: "COMPATIBILITY.md#what-is-promised; COMPATIBILITY.md#recorded-sdks",
	},
	{
		q: "How fresh is the data?",
		a: "Events land in the tables on a five-minute roll and dashboard answers are cached for five minutes, so a number can be up to about five minutes behind, where PostHog's is readable in seconds. An SDK's event is acknowledged as quickly as PostHog acknowledges it. A faster path for urgent errors is planned, not built.",
		source: "COMPATIBILITY.md#what-is-not-promised-freshness; ROADMAP.md#freshness-has-two-paths",
	},
	{
		q: "Which frameworks does it support?",
		a: "TanStack Start and Astro come first: @plovent/vite for TanStack Start and any other Vite site, and @plovent/astro through astro add. Anything else takes @plovent/browser's script tag. Next.js through vinext is not planned soon.",
		source: "README.md#install-on-a-site; ROADMAP.md#refocus-2026-10-08-one-workflow-first",
	},
	{
		q: "Do I need a cookie banner?",
		a: "Plovent handles consent by default with the Vite plugin and the Astro integration: it asks only where the visitor's country requires it (by default the EU, the EEA, the UK, Switzerland, and anyone it cannot place), and counts visitors without cookies, by a hash whose salt is deleted after the day, until they say yes. The banner ships with the client, and the deployment writes a privacy notice from what it does.",
		source: "packages/browser/README.md#consent-and-privacy; API.md §5.46",
	},
	{
		q: "Can the agent change my site without me?",
		a: "An agent's token is held by your project's limits: it widens a flag or experiment one step at a time, 1, 5, 10, 25 and 50%, 30 minutes apart, never past half the traffic on its own, and guardrails roll a change back when errors rise. What the limits refuse becomes a request for you to approve, and every change is recorded and can be put back. Code changes go through a pull request, and its review is the human checkpoint.",
		source:
			"apps/site/content/docs/agents.mdx#what-it-may-change; packages/skills/skills/running-measured-changes/SKILL.md (line 23)",
	},
	{
		q: "Is Plovent affiliated with Cloudflare?",
		a: "No. Plovent is independent and not affiliated with Cloudflare or PostHog.",
		source: "apps/site/src/components/footer.tsx (line 28); NOTICE",
	},
	{
		q: "How is it licensed?",
		a: "Apache-2.0, except the commercial/ directory, which holds what exists to run Plovent as a service for other people. Everything you need to run it yourself is Apache-2.0, and contributions are covered by a CLA.",
		source: "README.md#licensing; LICENSING.md",
	},
];
