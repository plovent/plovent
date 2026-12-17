/**
 * The compatibility tables, built from the recordings: which SDKs Plovent
 * is tested against, at which versions, and which of PostHog's contracts each
 * one passed. What COMPATIBILITY.md promises about PostHog's SDKs is what these
 * tables say, so they are generated rather than written:
 *
 *   pnpm compatibility      rewrites them in COMPATIBILITY.md and README.md here
 *
 * `record.sh` runs it after recording, and compatibility.test.ts fails while a
 * table is stale.
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, "..");

interface Recording {
	sdk: { name: string; version: string; type: string };
	protocol: string;
	recorded_at: string;
	tests: Record<string, { passed: boolean | null; requests: unknown[] }>;
}

/**
 * What a recording cannot say about its SDK: its name on its registry, where
 * the build came from, and what ran it.
 */
const SDKS: Record<
	string,
	{ name: string; runsIn: string; build: (version: string, protocol: string) => string }
> = {
	"posthog-js": {
		name: "posthog-js",
		runsIn: "headless Chrome",
		build: (version) => `${version} (npm)`,
	},
	"posthog-node": {
		name: "posthog-node",
		runsIn: "Node",
		build: (version, protocol) =>
			`${version} (npm), ${protocol === "v1" ? "`POSTHOG_CAPTURE_MODE=v1`" : "by default"}`,
	},
	"posthog-python": {
		name: "posthog-python",
		runsIn: "Python",
		build: (version, protocol) =>
			`${version} (PyPI), ${protocol === "v1" ? '`capture_mode="v1"`' : "by default"}`,
	},
	"posthog-go": {
		name: "posthog-go",
		runsIn: "Go",
		build: (version, protocol) =>
			`${version} (Go modules), ${protocol === "v1" ? "`CaptureModeAnalyticsV1`" : "by default"}`,
	},
	"posthog-ruby-async": {
		name: "posthog-ruby",
		runsIn: "Ruby",
		build: (version) => `${version} (RubyGems), its async consumer, the default`,
	},
	"posthog-php-lib_curl": {
		name: "posthog-php",
		runsIn: "PHP",
		build: (version) => `${version} (Packagist), its libcurl consumer, the default`,
	},
	"posthog-dotnet": {
		name: "posthog-dotnet",
		runsIn: ".NET",
		build: (version) => `${version} (NuGet), by default`,
	},
	"posthog-rs-v0": {
		name: "posthog-rs",
		runsIn: "Rust",
		build: (version) => `${version} (crates.io), by default`,
	},
	"posthog-rs-v1": {
		name: "posthog-rs",
		runsIn: "Rust",
		build: (version) => `${version} (crates.io), its \`capture-v1\` feature`,
	},
	"posthog-browser": {
		name: "@posthog/browser",
		runsIn: "headless Chrome",
		build: (version) => {
			const [release, commit] = version.split("+");
			return `${release} at posthog-js \`${commit}\`, **unreleased**`;
		},
	},
	"plovent-browser": {
		name: "@plovent/browser",
		runsIn: "headless Chrome",
		build: (version) => `${version}, this repository's \`packages/browser\``,
	},
	"posthog-react-native": {
		name: "posthog-react-native",
		runsIn: "Node, React Native stood in",
		build: (version) => `${version} (npm), by default`,
	},
	"plovent-react-native": {
		name: "@plovent/react-native",
		runsIn: "Node, React Native stood in",
		build: (version) => `${version}, this repository's \`packages/react-native\``,
	},
};

const PROTOCOLS: Record<string, string> = { v0: "First (v0)", v1: "Capture V1" };

/** The recordings: the first protocol's, then Capture V1's; each in the order of `SDKS`. */
export function loadRecordings(): Recording[] {
	const dir = join(HERE, "corpus");
	const order = Object.keys(SDKS);
	const rank = (name: string) => (order.includes(name) ? order.indexOf(name) : order.length);
	return readdirSync(dir)
		.filter((file) => file.endsWith(".json"))
		.map((file) => JSON.parse(readFileSync(join(dir, file), "utf8")) as Recording)
		.sort(
			(a, b) =>
				a.protocol.localeCompare(b.protocol) ||
				rank(a.sdk.name) - rank(b.sdk.name) ||
				a.sdk.name.localeCompare(b.sdk.name),
		);
}

type Verdict = "passed" | "failed" | "skipped";

function verdict(test: { passed: boolean | null }): Verdict {
	return test.passed === true ? "passed" : test.passed === false ? "failed" : "skipped";
}

function count(tests: Recording["tests"]): Record<Verdict, number> {
	const counts = { passed: 0, failed: 0, skipped: 0 };
	for (const test of Object.values(tests)) counts[verdict(test)]++;
	return counts;
}

/** One row per recorded SDK. */
export function recordingsTable(recordings: Recording[]): string {
	const rows = recordings.map((recording) => {
		const known = SDKS[recording.sdk.name];
		const { passed, failed, skipped } = count(recording.tests);
		const requests = Object.values(recording.tests).reduce((n, t) => n + t.requests.length, 0);
		return [
			known?.name ?? recording.sdk.name,
			known ? known.build(recording.sdk.version, recording.protocol) : recording.sdk.version,
			PROTOCOLS[recording.protocol] ?? recording.protocol,
			known?.runsIn ?? recording.sdk.type,
			`${passed} / ${failed} / ${skipped}`,
			String(requests),
			recording.recorded_at.slice(0, 10),
		];
	});
	return table(
		[
			"SDK",
			"Build",
			"Protocol",
			"Runs in",
			"Contracts passed / failed / skipped",
			"Requests",
			"Recorded",
		],
		rows,
	);
}

/** One row per suite of contracts, one column per SDK recorded in `protocol`. */
export function contractsTable(all: Recording[], protocol: string): string {
	const recordings = all.filter((recording) => recording.protocol === protocol);
	const suites = [
		...new Set(recordings.flatMap((r) => Object.keys(r.tests).map((name) => suiteOf(name)))),
	].sort();
	const rows = suites.map((suite) => [
		`\`${suite}\``,
		...recordings.map((recording) => {
			const tests = Object.entries(recording.tests).filter(([name]) => suiteOf(name) === suite);
			if (tests.length === 0) return "—";
			const { passed, failed, skipped } = count(Object.fromEntries(tests));
			const extra = [failed ? `${failed} failed` : "", skipped ? `${skipped} skipped` : ""]
				.filter(Boolean)
				.join(", ");
			return `${passed} of ${tests.length}${extra ? ` (${extra})` : ""}`;
		}),
	]);
	return table(["Suite", ...recordings.map((r) => SDKS[r.sdk.name]?.name ?? r.sdk.name)], rows);
}

function suiteOf(test: string): string {
	return test.split(".")[0] as string;
}

function table(header: string[], rows: string[][]): string {
	return [
		`| ${header.join(" | ")} |`,
		`|${header.map(() => "---").join("|")}|`,
		...rows.map((row) => `| ${row.join(" | ")} |`),
	].join("\n");
}

/** Every generated table: the file it is in, its marker, and how it is built. */
export const SECTIONS: ReadonlyArray<{
	file: string;
	marker: string;
	render: (recordings: Recording[]) => string;
}> = [
	{ file: "COMPATIBILITY.md", marker: "recordings", render: recordingsTable },
	{ file: "COMPATIBILITY.md", marker: "contracts-v0", render: (r) => contractsTable(r, "v0") },
	{ file: "COMPATIBILITY.md", marker: "contracts-v1", render: (r) => contractsTable(r, "v1") },
	{ file: "conformance/README.md", marker: "recordings", render: recordingsTable },
];

const NOTE = "generated from the recordings by conformance/compatibility.ts";

/** A marker's section: its start comment, the lines between, and its end comment. */
function sectionPattern(marker: string): RegExp {
	return new RegExp(`<!-- ${marker}:start[^>]*-->\\n(?:([\\s\\S]*?)\\n)?<!-- ${marker}:end -->`);
}

/** The text between a marker's start and end comments, or null when it has none. */
export function sectionOf(text: string, marker: string): string | null {
	const match = sectionPattern(marker).exec(text);
	return match ? (match[1] ?? "") : null;
}

function withSection(text: string, marker: string, body: string): string {
	if (sectionOf(text, marker) === null) throw new Error(`No ${marker} section to write`);
	return text.replace(
		sectionPattern(marker),
		() => `<!-- ${marker}:start: ${NOTE} -->\n${body}\n<!-- ${marker}:end -->`,
	);
}

if (process.argv.includes("--write")) {
	const recordings = loadRecordings();
	for (const { file, marker, render } of SECTIONS) {
		const path = join(ROOT, file);
		writeFileSync(path, withSection(readFileSync(path, "utf8"), marker, render(recordings)));
	}
}
