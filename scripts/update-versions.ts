/**
 * Every version against its latest, and — with `--write` — each brought up
 * to the newest it may be, in its one home: `ncu -u` for the whole project.
 *
 *   pnpm check:latest     what is behind, and why anything is held
 *   pnpm update:latest    bring everything up, install, and `pnpm verify`
 *
 * Its homes are `scripts/check-versions.ts`'s: the npm packages in the pnpm
 * catalog; pnpm itself; Node; PySpark and Iceberg, in the daily job's
 * Dockerfile, each Spark script and `r2_spark.py`; the image's base, and so
 * Java and Python; DuckDB; ruff, in `.ruff.toml`; and the Workers'
 * compatibility date.
 *
 * A hold is derived from what decides it, never written down by hand, so it
 * lifts by itself when the fact changes:
 *
 * - a package another in the catalog peers on is held to that peer's range;
 * - vitest to 4 while the Workers test plugin loses workerd on 5, which two
 *   of workers-sdk's issues being open says (`VITEST_5_BLOCKERS`);
 * - `@types/node` to the Node the project runs;
 * - Node to its newest LTS release;
 * - PySpark to the newest minor Iceberg publishes a runtime for, and Iceberg
 *   to that runtime's newest release;
 * - Java to what that Spark's own documentation says it runs on;
 * - Python to what the image's Ubuntu ships;
 * - the compatibility date to what the oldest workerd a test or build runs
 *   supports, so they run the runtime production runs;
 * - the test pool's miniflare to the catalog's wrangler's own, through
 *   pnpm-workspace.yaml's overrides: the pool pins one of its own;
 * - the conformance adapters' SDKs to the builds the corpus was recorded
 *   against: moving one is re-recording it (`conformance/README.md`);
 * - and everything to releases at least a week old — npm, PyPI, Maven, DuckDB
 *   and the base image alike — `minimumReleaseAge` in `pnpm-workspace.yaml`.
 *   An exception: a
 *   version that fixes an advisory against what we run, found in OSV. An npm
 *   package's is excepted in `minimumReleaseAgeExclude`, naming the advisory;
 *   a requested first-party release, or one a person asked for once (REQUESTED
 *   with its date), is also excepted until ripe.
 *   a PySpark or Iceberg one is said, for a person to except.
 *
 * Usage: node --experimental-strip-types scripts/update-versions.ts [--write] [--no-verify]
 */

import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import semver from "semver";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const write = (path: string, text: string) => writeFileSync(join(ROOT, path), text);
const WRITE = process.argv.includes("--write");
const WORKERS = [
	"apps/auth/wrangler.jsonc",
	"apps/auth/wrangler.example.jsonc",
	"apps/edge-self/wrangler.jsonc",
	"apps/edge-self/wrangler.example.jsonc",
	"commercial/edge-hosted/wrangler.jsonc",
	...readdirSync(join(ROOT, "packages"))
		.map((name) => `packages/${name}/wrangler.jsonc`)
		.filter((path) => {
			try {
				read(path);
				return true;
			} catch {
				return false;
			}
		}),
];

async function json<T>(url: string, headers: Record<string, string> = {}): Promise<T> {
	const response = await fetch(url, {
		headers: { "user-agent": "plovent-versions", ...headers },
	});
	if (!response.ok) throw new Error(`${response.status} from ${url}`);
	return (await response.json()) as T;
}

async function text(url: string): Promise<string | null> {
	const response = await fetch(url);
	return response.ok ? response.text() : null;
}

/** The advisories against a version of a package, by their OSV ids: GHSA, PYSEC, … */
async function advisories(ecosystem: string, name: string, version: string): Promise<string[]> {
	const response = await fetch("https://api.osv.dev/v1/query", {
		method: "POST",
		headers: { "content-type": "application/json", "user-agent": "plovent-versions" },
		body: JSON.stringify({ version, package: { name, ecosystem } }),
	});
	if (!response.ok) throw new Error(`${response.status} from OSV for ${name} ${version}`);
	const body = (await response.json()) as { vulns?: Array<{ id: string; withdrawn?: string }> };
	return (body.vulns ?? [])
		.filter((vuln) => !vuln.withdrawn)
		.map((vuln) => vuln.id)
		.sort();
}

interface Row {
	what: string;
	home: string;
	current: string;
	target: string;
	latest: string;
	/** Why the target is not the latest, when it is not. */
	held?: string;
	/** Said whatever the target: a security exception, a fix waiting on a person. */
	note?: string;
	apply?: () => void;
}

const rows: Row[] = [];

// ---------------------------------------------------------------------------
// npm: the catalog, each package the newest every peer in it accepts.

interface Packument {
	"dist-tags": { latest: string };
	versions: Record<
		string,
		{ dependencies?: Record<string, string>; peerDependencies?: Record<string, string> }
	>;
	/** When each version was published: what the release-age guard reads. */
	time: Record<string, string>;
}

const workspace = read("pnpm-workspace.yaml");
// Keep a requested first-party release, or a release a person asked for once
// (REQUESTED, with its date and reason), installable until it passes the week,
// then drop its exception just like an aged-out advisory exception.
const firstParty = [
	...workspace.matchAll(
		/^\s*- "([^"\s#]+@\d[^"\s#]*)" # ((FIRST-PARTY|REQUESTED \d{4}-\d{2}-\d{2}): .+)$/gm,
	),
].map((match) => ({
	entry: match[1] as string,
	fixes: [match[2] as string],
	requested: (match[3] as string).startsWith("REQUESTED"),
}));
const firstPartyVersions = new Set(firstParty.map(({ entry }) => entry));
const catalogBlock = /^catalog:\n((?:[ \t]+.*\n)+)/m.exec(workspace)?.[1] ?? "";
const catalog = new Map(
	[...catalogBlock.matchAll(/^\s+"?([^":]+)"?:\s*(\S+)\s*$/gm)].map((m) => [
		m[1] as string,
		m[2] as string,
	]),
);
// pnpm installs a release only once it is this old (`minimumReleaseAge`, in
// minutes): a version younger than that is not a candidate, however new.
const minutes = Number(/^minimumReleaseAge:\s*(\d+)$/m.exec(workspace)?.[1] ?? 1440);
const ripe = (published: string | undefined) =>
	published !== undefined && Date.now() - Date.parse(published) >= minutes * 60_000;
const wait =
	minutes % 1440 === 0
		? `${minutes / 1440} day${minutes === 1440 ? "" : "s"}`
		: minutes % 60 === 0
			? `${minutes / 60} h`
			: `${minutes} minutes`;
const manifest = JSON.parse(read("package.json")) as {
	packageManager: string;
	devEngines: { runtime: { name: string; version: string; onFail: string } };
};

const nodes = await json<Array<{ version: string; date: string; lts: string | false }>>(
	"https://nodejs.org/dist/index.json",
);
const lts = nodes.find((release) => release.lts && ripe(release.date));
const nodeNow = manifest.devEngines.runtime.version;
const nodeTarget = lts && semver.gt(lts.version, nodeNow) ? lts.version.slice(1) : nodeNow;
rows.push({
	what: "Node",
	home: "package.json devEngines",
	current: nodeNow,
	target: nodeTarget,
	latest: nodes[0]?.version.slice(1) ?? "?",
	held: `the newest LTS (${lts?.lts}) at least ${wait} old`,
	apply: () => {
		const next = {
			...manifest,
			devEngines: {
				...manifest.devEngines,
				runtime: { ...manifest.devEngines.runtime, version: nodeTarget },
			},
		};
		write("package.json", `${JSON.stringify(next, null, 2)}\n`);
	},
});
const nodeMajor = semver.major(nodeTarget);

const packuments = new Map<string, Packument>();
await Promise.all(
	[...catalog.keys(), "pnpm"].map(async (name) => {
		packuments.set(
			name,
			// The full document: only it says when each version was published.
			await json<Packument>(`https://registry.npmjs.org/${name.replace("/", "%2F")}`),
		);
	}),
);
// A release above `latest` — pnpm's own `next`, say — is not one its
// maintainers have given everyone yet, however old: `ncu` passes it by too.
const offered = (name: string) => {
	const latest = packuments.get(name)?.["dist-tags"].latest ?? "0.0.0";
	return Object.keys(packuments.get(name)?.versions ?? {}).filter(
		(v) => semver.valid(v) && !semver.prerelease(v) && semver.lte(v, latest),
	);
};
const stable = (name: string) =>
	offered(name).filter(
		(v) => ripe(packuments.get(name)?.time[v]) || firstPartyVersions.has(`${name}@${v}`),
	);

// Vitest 5 under the Workers test plugin, which accepts it: a Worker with a
// large module graph, as the API's is, loses its workerd between test files
// (cloudflare/workers-sdk#16331 and #16349: the API's project, four runs of
// four on vitest 5.1.2 and the plugin's 1.10.1, none of three on 4.1.12).
// Held to 4 while either is open, which GitHub is asked, so that it lifts by
// itself; and held where GitHub does not answer.
const VITEST_5_BLOCKERS = [16331, 16349];
const vitest5Blocked = (
	await Promise.all(
		VITEST_5_BLOCKERS.map(async (issue) => {
			try {
				const { state } = await json<{ state: string }>(
					`https://api.github.com/repos/cloudflare/workers-sdk/issues/${issue}`,
				);
				return state === "open" ? issue : null;
			} catch {
				return issue;
			}
		}),
	)
).filter((issue) => issue !== null);

let targets = new Map(
	[...catalog].map(([name]) => [
		name,
		packuments.get(name)?.["dist-tags"].latest ?? catalog.get(name) ?? "",
	]),
);
const why = new Map<string, string>();
let ranges = new Map<string, Array<{ range: string; by: string }>>();
for (let round = 0; round < 6; round++) {
	ranges = new Map();
	const add = (name: string, range: string, by: string) =>
		ranges.set(name, [...(ranges.get(name) ?? []), { range, by }]);
	add("@types/node", `${nodeMajor}.x`, `Node ${nodeMajor}, which the project runs`);
	if (vitest5Blocked.length > 0 && catalog.has("@cloudflare/vitest-plugin")) {
		add(
			"vitest",
			"<5",
			`@cloudflare/vitest-plugin loses workerd on vitest 5 while cloudflare/workers-sdk#${vitest5Blocked.join(" and #")} stay open`,
		);
	}
	for (const [name, version] of targets) {
		for (const [peer, range] of Object.entries(
			packuments.get(name)?.versions[version]?.peerDependencies ?? {},
		)) {
			if (catalog.has(peer)) add(peer, range, `${name} ${version} accepts ${range}`);
		}
	}
	const next = new Map<string, string>();
	for (const [name, current] of catalog) {
		const wanted = ranges.get(name) ?? [];
		const fits = stable(name).filter((v) =>
			wanted.every(({ range }) => semver.satisfies(v, range)),
		);
		const best = semver.maxSatisfying(fits, "*") ?? current;
		// Never down, but for a version its peers do not accept, or too new to
		// be installed: that one moves.
		const accepted =
			(ripe(packuments.get(name)?.time[current]) || firstPartyVersions.has(`${name}@${current}`)) &&
			wanted.every(({ range }) => semver.satisfies(current, range));
		next.set(name, accepted && semver.gt(current, best) ? current : best);
		const latest = packuments.get(name)?.["dist-tags"].latest ?? current;
		const binding = wanted.find(({ range }) => !semver.satisfies(latest, range));
		if (binding) why.set(name, binding.by);
		else if (
			!ripe(packuments.get(name)?.time[latest]) &&
			!firstPartyVersions.has(`${name}@${latest}`)
		) {
			why.set(name, `${latest} is under ${wait} old, and pnpm waits`);
		} else why.delete(name);
	}
	const settled = [...next].every(([name, version]) => targets.get(name) === version);
	targets = next;
	if (settled) break;
}
// A version with an advisory against it moves to a release without: of
// those that fix some and bring none of their own, the one left with the
// fewest, and of those the oldest — the least that is new, and the longest
// looked at. The one in use is among them when the plan was to move up, so a
// release reported since — broken, or malicious (OSV's MAL-) — is not moved
// to. A newer one is the one exception to the week, recorded with the
// advisories it answers. Asked of the version planned, not the one in use:
// last week's exception, still under the week, would otherwise lose to an
// older release with the advisory the exception was made for. An advisory no
// release fixes yet is said, for a person to weigh.
const exceptions = new Map<string, { version: string; fixes: string[] }>();
const stayed = new Map<string, { from: string; ids: string[] }>();
const unfixed = new Map<string, string[]>();
for (const [name, current] of catalog) {
	const planned = targets.get(name) ?? "";
	const against = await advisories("npm", name, planned);
	if (against.length === 0) continue;
	const wanted = ranges.get(name) ?? [];
	const candidates = offered(name)
		.filter((v) => semver.gt(v, planned) || (v === current && semver.lt(current, planned)))
		.filter((v) => wanted.every(({ range }) => semver.satisfies(v, range)))
		.sort(semver.compare);
	let best: { version: string; left: string[] } | undefined;
	for (const candidate of candidates) {
		const left = await advisories("npm", name, candidate);
		const fixesSome = left.length < against.length && left.every((id) => against.includes(id));
		if (fixesSome && (!best || left.length < best.left.length)) best = { version: candidate, left };
		if (best?.left.length === 0) break;
	}
	if (best) {
		const { version, left } = best;
		const fixes = against.filter((id) => !left.includes(id));
		targets.set(name, version);
		if (semver.gt(version, planned)) exceptions.set(name, { version, fixes });
		else stayed.set(name, { from: planned, ids: fixes });
	}
	const open = best?.left ?? against;
	if (open.length > 0) unfixed.set(name, open);
}

for (const [name, current] of catalog) {
	const target = targets.get(name) ?? current;
	const latest = packuments.get(name)?.["dist-tags"].latest ?? current;
	const excepted = exceptions.get(name);
	const kept = stayed.get(name);
	const open = unfixed.get(name);
	const notes = [
		...(excepted ? [`excepted from the week: fixes ${excepted.fixes.join(", ")}`] : []),
		...(kept ? [`not moved to ${kept.from}, which has ${kept.ids.join(", ")}`] : []),
		...(open ? [`no release fixes ${open.join(", ")} yet`] : []),
	];
	const patched = new RegExp(
		`^\\s+"${name.replace(/[/.]/g, "\\$&")}@${current.replace(/\./g, "\\.")}":\\s*(\\S+)$`,
		"m",
	).exec(workspace);
	rows.push({
		what: name,
		home: "pnpm-workspace.yaml catalog",
		current,
		target,
		latest,
		...(why.has(name) ? { held: why.get(name) } : {}),
		...(notes.length > 0 ? { note: notes.join("; ") } : {}),
		apply: () => {
			let yaml = read("pnpm-workspace.yaml").replace(
				new RegExp(
					`^(\\s+"?${name.replace(/[/.]/g, "\\$&")}"?:\\s*)${current.replace(/\./g, "\\.")}$`,
					"m",
				),
				`$1${target}`,
			);
			// A patched package's patch is keyed by its version: re-keyed, and
			// pnpm refuses the install if it no longer applies.
			if (patched) {
				const from = patched[1] as string;
				const to = from.replace(`@${current}.patch`, `@${target}.patch`);
				yaml = yaml.replace(`"${name}@${current}": ${from}`, `"${name}@${target}": ${to}`);
				renameSync(join(ROOT, from), join(ROOT, to));
			}
			write("pnpm-workspace.yaml", yaml);
		},
	});
}

// The test pool's miniflare: the one the catalog's wrangler runs, through
// pnpm-workspace.yaml's overrides, so the pool's own pin never gives the
// tests another runtime. Moved with wrangler; `scripts/check-versions.ts`
// holds the two together.
{
	const overrides = /^overrides:\n((?:[ \t]+.*\n)+)/m.exec(workspace)?.[1] ?? "";
	const current =
		/^\s+"@cloudflare\/vitest-plugin>miniflare":\s*"?([^"\s]+)"?\s*$/m.exec(overrides)?.[1] ?? "";
	const wrangler = targets.get("wrangler") ?? catalog.get("wrangler") ?? "";
	const target = packuments.get("wrangler")?.versions[wrangler]?.dependencies?.miniflare ?? current;
	rows.push({
		what: "the test pool's miniflare",
		home: "pnpm-workspace.yaml overrides",
		current,
		target,
		latest: target,
		apply: () => {
			write(
				"pnpm-workspace.yaml",
				read("pnpm-workspace.yaml").replace(
					/^(\s+"@cloudflare\/vitest-plugin>miniflare":\s*)\S+$/m,
					`$1${target}`,
				),
			);
		},
	});
}

// The exceptions pnpm reads: each version still under the week, and the
// advisories it fixes. One no longer needed — aged past the week, or moved
// from — is dropped.
{
	const listed = [
		...(/^minimumReleaseAgeExclude:\n((?:[ \t]+-.*\n)*)/m.exec(workspace)?.[1] ?? "").matchAll(
			/-\s+"?([^"\s#]+)"?/g,
		),
	].map((m) => m[1] as string);
	const wanted = [...exceptions]
		.filter(([name, { version }]) => !ripe(packuments.get(name)?.time[version]))
		.map(([name, { version, fixes }]) => ({ entry: `${name}@${version}`, fixes }));
	for (const entry of firstParty) {
		const split = entry.entry.lastIndexOf("@");
		const name = entry.entry.slice(0, split);
		const version = entry.entry.slice(split + 1);
		if (
			(entry.requested || targets.get(name) === version) &&
			!ripe(packuments.get(name)?.time[version]) &&
			!wanted.some((w) => w.entry === entry.entry)
		) {
			wanted.push(entry);
		}
	}
	const say = (entries: string[]) => (entries.length ? entries.join(" ") : "none");
	rows.push({
		what: "exceptions to the week",
		home: "pnpm-workspace.yaml",
		current: say(listed),
		target: say(wanted.map((w) => w.entry)),
		latest: say(wanted.map((w) => w.entry)),
		apply: () => {
			let yaml = read("pnpm-workspace.yaml").replace(
				/^minimumReleaseAgeExclude:\n(?:[ \t]+-.*\n)*/m,
				"",
			);
			if (wanted.length > 0) {
				const list = wanted.map((w) => `  - "${w.entry}" # ${w.fixes.join(", ")}`).join("\n");
				yaml = yaml.replace(
					/^(minimumReleaseAge:\s*\d+\n)/m,
					`$1minimumReleaseAgeExclude:\n${list}\n`,
				);
			}
			write("pnpm-workspace.yaml", yaml);
		},
	});
}

const pnpmNow = manifest.packageManager.replace(/^pnpm@/, "");
// pnpm itself waits the week too: a version too new moves back, as a package does.
const pnpmReady = semver.maxSatisfying(stable("pnpm"), "*") ?? pnpmNow;
const pnpmTarget =
	ripe(packuments.get("pnpm")?.time[pnpmNow]) && semver.gt(pnpmNow, pnpmReady)
		? pnpmNow
		: pnpmReady;
const pnpmLatest = packuments.get("pnpm")?.["dist-tags"].latest ?? pnpmNow;
rows.push({
	what: "pnpm",
	home: "package.json packageManager",
	current: pnpmNow,
	target: pnpmTarget,
	latest: pnpmLatest,
	...(pnpmTarget !== pnpmLatest ? { held: `${pnpmLatest} is under ${wait} old` } : {}),
	apply: () => {
		const now = JSON.parse(read("package.json")) as Record<string, unknown>;
		write(
			"package.json",
			`${JSON.stringify({ ...now, packageManager: `pnpm@${pnpmTarget}` }, null, 2)}\n`,
		);
	},
});

// ---------------------------------------------------------------------------
// Spark, Iceberg, Java and Python: the daily job's image.

const dockerfile = read("containers/daily/Dockerfile");
const sparkNow = /pyspark==([\d.]+)/.exec(dockerfile)?.[1] ?? "";
const icebergNow = /iceberg-spark-runtime-([\d.]+)_2\.13\/([\d.]+)\//.exec(dockerfile);
const sparkLine = icebergNow?.[1] ?? "";
const icebergVersion = icebergNow?.[2] ?? "";
const pypi = await json<{
	releases: Record<string, Array<{ upload_time_iso_8601: string }>>;
}>("https://pypi.org/pypi/pyspark/json");
const released = Object.keys(pypi.releases)
	.filter((v) => /^\d+\.\d+\.\d+$/.test(v))
	.sort(semver.rcompare);
// A release is as old as its newest file: uv compares each file's upload.
const uploaded = (v: string) =>
	(pypi.releases[v] ?? [])
		.map((file) => file.upload_time_iso_8601)
		.sort()
		.at(-1);
const sparks = released.filter((v) => ripe(uploaded(v)));
const mavenVersions = async (artifact: string): Promise<string[]> => {
	const xml = await text(
		`https://repo1.maven.org/maven2/org/apache/iceberg/${artifact}/maven-metadata.xml`,
	);
	return [...(xml ?? "").matchAll(/<version>(\d+\.\d+\.\d+)<\/version>/g)]
		.map((m) => m[1] as string)
		.sort(semver.rcompare);
};
/** The newest release of an artifact whose jar is a week old: Maven Central's `Last-Modified`. */
const mavenNewest = async (artifact: string): Promise<string | null> => {
	for (const version of await mavenVersions(artifact)) {
		const jar = await fetch(
			`https://repo1.maven.org/maven2/org/apache/iceberg/${artifact}/${version}/${artifact}-${version}.jar`,
			{ method: "HEAD" },
		);
		if (ripe(jar.headers.get("last-modified") ?? undefined)) return version;
	}
	return null;
};
let spark = sparkNow;
let iceberg = icebergVersion;
let sparkHeld: string | undefined;
for (const candidate of sparks) {
	const line = candidate.split(".").slice(0, 2).join(".");
	const runtime = await mavenNewest(`iceberg-spark-runtime-${line}_2.13`);
	if (runtime) {
		spark = semver.gt(candidate, sparkNow) ? candidate : sparkNow;
		iceberg = runtime;
		break;
	}
	sparkHeld ??= `Iceberg has no week-old runtime for Spark ${line} yet`;
}
const sparkLineTarget = spark.split(".").slice(0, 2).join(".");
const bundle = (await mavenVersions("iceberg-aws-bundle"))[0] ?? null;
// A fix under the week, for a person to except: uv's `exclude-newer-package`
// in each script, and the Dockerfile's pin.
const sparkAdvisories = await advisories("PyPI", "pyspark", spark);
let sparkFix: string | undefined;
for (const candidate of released.filter((v) => semver.gt(v, spark))) {
	if (
		(await advisories("PyPI", "pyspark", candidate)).every((id) => !sparkAdvisories.includes(id))
	) {
		sparkFix = candidate;
		break;
	}
}
rows.push({
	what: "PySpark",
	home: "Dockerfile, each Spark script",
	current: sparkNow,
	target: spark,
	latest: released[0] ?? "?",
	...(sparkHeld && spark !== released[0]
		? { held: sparkHeld }
		: spark !== released[0]
			? { held: `${released[0]} is under a week old` }
			: {}),
	...(sparkAdvisories.length > 0
		? {
				note: `${spark} has ${sparkAdvisories.join(", ")}${sparkFix ? `; ${sparkFix} fixes them, under the week: except it by hand` : "; nothing fixes them yet"}`,
			}
		: {}),
	apply: () => {
		write(
			"containers/daily/Dockerfile",
			read("containers/daily/Dockerfile").replace(`pyspark==${sparkNow}`, `pyspark==${spark}`),
		);
		for (const file of readdirSync(join(ROOT, "scripts")).filter((name) => name.endsWith(".py"))) {
			const path = `scripts/${file}`;
			write(path, read(path).replace(`pyspark==${sparkNow}`, `pyspark==${spark}`));
		}
	},
});
/**
 * A jar's SHA-256, as Maven Central publishes it beside the jar. The Dockerfile's
 * `ADD --checksum` names it, so a version moved without it is an image that
 * cannot be built: 1.11.0's stayed under 1.12.0's address once, and nothing said
 * so until the image was next built.
 */
const jarSum = async (artifact: string, version: string): Promise<string | undefined> => {
	const sum = (
		await text(
			`https://repo1.maven.org/maven2/org/apache/iceberg/${artifact}/${version}/${artifact}-${version}.jar.sha256`,
		)
	)?.trim();
	return sum && /^[0-9a-f]{64}$/.test(sum) ? sum : undefined;
};
const jarsMove = iceberg !== icebergVersion || sparkLineTarget !== sparkLine;
const runtimeSum = jarsMove
	? await jarSum(`iceberg-spark-runtime-${sparkLineTarget}_2.13`, iceberg)
	: undefined;
const bundleSum = jarsMove ? await jarSum("iceberg-aws-bundle", iceberg) : undefined;
rows.push({
	what: "Iceberg",
	home: "Dockerfile, r2_spark.py",
	current: icebergVersion,
	target: iceberg,
	latest: bundle ?? "?",
	...(bundle && iceberg !== bundle
		? { held: `the Spark ${sparkLineTarget} runtime's newest is ${iceberg}` }
		: {}),
	apply: () => {
		const swap = (s: string) =>
			s
				.replaceAll(
					`iceberg-spark-runtime-${sparkLine}_2.13`,
					`iceberg-spark-runtime-${sparkLineTarget}_2.13`,
				)
				.replaceAll(
					`-${sparkLineTarget}_2.13/${icebergVersion}/`,
					`-${sparkLineTarget}_2.13/${iceberg}/`,
				)
				.replaceAll(`_2.13-${icebergVersion}.jar`, `_2.13-${iceberg}.jar`)
				.replaceAll(`_2.13:${icebergVersion}`, `_2.13:${iceberg}`)
				.replaceAll(
					`iceberg-aws-bundle/${icebergVersion}/iceberg-aws-bundle-${icebergVersion}.jar`,
					`iceberg-aws-bundle/${iceberg}/iceberg-aws-bundle-${iceberg}.jar`,
				)
				.replaceAll(`iceberg-aws-bundle-${icebergVersion}.jar`, `iceberg-aws-bundle-${iceberg}.jar`)
				.replaceAll(`iceberg-aws-bundle:${icebergVersion}`, `iceberg-aws-bundle:${iceberg}`);
		if (!runtimeSum || !bundleSum)
			throw new Error(`Maven Central gave no SHA-256 for Iceberg ${iceberg}'s jars`);
		// Each `ADD --checksum=sha256:… \` is followed by its jar's address on the next line.
		const sums = (s: string) =>
			s
				.replace(
					/(--checksum=sha256:)[0-9a-f]{64}(\s*\\\n\s*\S*\/iceberg-spark-runtime-)/,
					`$1${runtimeSum}$2`,
				)
				.replace(
					/(--checksum=sha256:)[0-9a-f]{64}(\s*\\\n\s*\S*\/iceberg-aws-bundle\/)/,
					`$1${bundleSum}$2`,
				);
		write("containers/daily/Dockerfile", sums(swap(read("containers/daily/Dockerfile"))));
		write("scripts/r2_spark.py", swap(read("scripts/r2_spark.py")));
	},
});

// Java: what that Spark runs on, by its own documentation; the image's newest such line.
const base = /ARG BASE=(eclipse-temurin):(\d+)-(\w+)-(\w+)@(sha256:[0-9a-f]+)/.exec(dockerfile);
if (base) {
	const [, image, javaNow, flavour, distro, digestNow] = base as unknown as string[];
	const docs =
		(await text(`https://spark.apache.org/docs/${spark}/index.html`)) ??
		(await text(`https://spark.apache.org/docs/${sparkLineTarget}.0/index.html`)) ??
		"";
	const supported = (
		/Spark runs on Java ([\d/]+)/.exec(docs.replace(/<[^>]+>/g, " "))?.[1] ??
		javaNow ??
		""
	)
		.split("/")
		.map(Number);
	const javaTarget = String(Math.max(...supported.filter((major) => major >= Number(javaNow))));
	const token = (
		await json<{ token: string }>(
			`https://auth.docker.io/token?service=registry.docker.io&scope=repository:library/${image}:pull`,
		)
	).token;
	const registry = (path: string, accept: string) =>
		json<Record<string, unknown>>(`https://registry-1.docker.io/v2/library/${image}/${path}`, {
			authorization: `Bearer ${token}`,
			accept,
		});
	const INDEX =
		"application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json";
	const MANIFEST =
		"application/vnd.oci.image.manifest.v1+json, application/vnd.docker.distribution.manifest.v2+json";
	/** When an image was built: its linux/amd64 config's `created`, which is what the job runs. */
	const builtOf = async (digest: string): Promise<string> => {
		const index = (await registry(`manifests/${digest}`, INDEX)) as {
			manifests?: Array<{ digest: string; platform?: { os: string; architecture: string } }>;
		};
		const amd64 = index.manifests?.find(
			(m) => m.platform?.os === "linux" && m.platform.architecture === "amd64",
		);
		const manifest = (await registry(`manifests/${amd64?.digest ?? digest}`, MANIFEST)) as {
			config: { digest: string };
		};
		return String((await registry(`blobs/${manifest.config.digest}`, "*/*")).created);
	};
	const tag = `${javaTarget}-${flavour}-${distro}`;
	const head = await fetch(`https://registry-1.docker.io/v2/library/${image}/manifests/${tag}`, {
		method: "HEAD",
		headers: { authorization: `Bearer ${token}`, accept: INDEX },
	});
	const newest = head.headers.get("docker-content-digest") ?? digestNow ?? "";
	// The tag is rebuilt every week or two, and a registry keeps no history of
	// it: so the digests seen are kept here, each with when it was built, and
	// the newest a week old is the one pinned.
	const HISTORY = "containers/daily/base-images.json";
	const seen = JSON.parse(read(HISTORY)) as Array<{ image: string; digest: string; built: string }>;
	for (const [name, digest] of [
		[`${image}:${javaNow}-${flavour}-${distro}`, digestNow ?? ""],
		[`${image}:${tag}`, newest],
	] as const) {
		if (!seen.some((entry) => entry.digest === digest)) {
			seen.push({ image: name, digest, built: await builtOf(digest) });
		}
	}
	const pick = (name: string) =>
		seen
			.filter((entry) => entry.image === name && ripe(entry.built))
			.sort((a, b) => b.built.localeCompare(a.built))[0];
	const pinned = `${image}:${javaNow}-${flavour}-${distro}`;
	const chosen = pick(`${image}:${tag}`) ??
		pick(pinned) ?? { image: pinned, digest: digestNow ?? "", built: "" };
	const shown = (name: string, digest: string) => `${name.split(":")[1]}@${digest.slice(7, 19)}`;
	rows.push({
		what: "Java, the image's base",
		home: "Dockerfile ARG BASE",
		current: shown(pinned, digestNow ?? ""),
		target: shown(chosen.image, chosen.digest),
		latest: shown(`${image}:${tag}`, newest),
		held:
			chosen.digest === newest
				? `Spark ${sparkLineTarget} runs on Java ${supported.join("/")}`
				: `the newest ${tag} was built under a week ago; ${chosen.digest.slice(7, 19)} was built ${chosen.built.slice(0, 10)}`,
		apply: () => {
			write(HISTORY, `${JSON.stringify(seen, null, "\t")}\n`);
			write(
				"containers/daily/Dockerfile",
				read("containers/daily/Dockerfile").replace(
					`${pinned}@${digestNow}`,
					`${chosen.image}@${chosen.digest}`,
				),
			);
		},
	});
	const cycles = await json<Array<{ cycle: string }>>("https://endoflife.date/api/python.json");
	rows.push({
		what: "Python",
		home: ".python-version",
		current: read(".python-version").trim(),
		target: read(".python-version").trim(),
		latest: cycles[0]?.cycle ?? "?",
		held: `the image's Ubuntu (${distro}) ships it, and check-versions keeps the two equal`,
	});
}

// DuckDB: the answer tests' engine.
{
	const pin = /const DUCKDB = "([\d.]+)";/.exec(read("scripts/check-versions.ts"))?.[1] ?? "";
	const releases = (
		await json<
			Array<{ tag_name: string; published_at: string; draft: boolean; prerelease: boolean }>
		>("https://api.github.com/repos/duckdb/duckdb/releases?per_page=30")
	).filter((r) => !r.draft && !r.prerelease);
	const ready = releases.find((r) => ripe(r.published_at)) ?? releases[0];
	const release = (ready?.tag_name ?? `v${pin}.0`).replace(/^v/, "");
	const line = release.split(".").slice(0, 2).join(".");
	rows.push({
		what: "DuckDB",
		home: "scripts/check-versions.ts",
		current: pin,
		target: semver.gt(`${line}.0`, `${pin}.0`) ? line : pin,
		// The pin is a line: its newest release is that line's latest.
		latest: line,
		apply: () =>
			write(
				"scripts/check-versions.ts",
				read("scripts/check-versions.ts").replace(
					`const DUCKDB = "${pin}";`,
					`const DUCKDB = "${line}";`,
				),
			),
	});
}

// ruff: the Python linter and formatter, from PyPI. `.ruff.toml` pins it and
// `scripts/ruff.sh` has uv fetch it only once it is a week old, so a release
// is as old as its newest file, as uv sees it. A fix under the week is said,
// for a person to except.
const ruffNow = /^required-version\s*=\s*"==([\d.]+)"$/m.exec(read(".ruff.toml"))?.[1] ?? "";
{
	const index = await json<{
		releases: Record<string, Array<{ upload_time_iso_8601: string }>>;
	}>("https://pypi.org/pypi/ruff/json");
	const at = (v: string) =>
		(index.releases[v] ?? [])
			.map((file) => file.upload_time_iso_8601)
			.sort()
			.at(-1);
	const versions = Object.keys(index.releases)
		.filter((v) => /^\d+\.\d+\.\d+$/.test(v) && at(v))
		.sort(semver.rcompare);
	const target = versions.find((v) => ripe(at(v))) ?? ruffNow;
	const against = await advisories("PyPI", "ruff", target);
	rows.push({
		what: "ruff",
		home: ".ruff.toml",
		current: ruffNow,
		target,
		latest: versions[0] ?? "?",
		...(target !== versions[0] ? { held: `${versions[0]} is under ${wait} old` } : {}),
		...(against.length > 0
			? { note: `${target} has ${against.join(", ")}: except a fix by hand` }
			: {}),
		apply: () => write(".ruff.toml", read(".ruff.toml").replace(`"==${ruffNow}"`, `"==${target}"`)),
	});
}

// The conformance adapters' SDKs: recorded builds, held on purpose.
{
	const adapters = JSON.parse(read("conformance/adapters/package.json")) as {
		dependencies: Record<string, string>;
	};
	for (const [name, version] of Object.entries(adapters.dependencies)) {
		if (!name.startsWith("posthog")) continue;
		const latest = (
			await json<Packument>(`https://registry.npmjs.org/${name}`, {
				accept: "application/vnd.npm.install-v1+json",
			})
		)["dist-tags"].latest;
		rows.push({
			what: name,
			home: "conformance/adapters",
			current: version,
			target: version,
			latest,
			held: "the corpus was recorded against it: moving it is re-recording",
		});
	}
}

// ---------------------------------------------------------------------------
// The compatibility date: what the oldest workerd a test or build runs (the
// test pool's, or the one the Astro adapter's Vite plugin pins) supports. Read
// from the installed runtimes, so after the install a write does.

async function compatibility(): Promise<Row> {
	const dates = WORKERS.map(
		(path) => /"compatibility_date":\s*"([\d-]+)"/.exec(read(path))?.[1] ?? "",
	);
	const store = join(ROOT, "node_modules/.pnpm");
	const supported: string[] = [];
	for (const name of readdirSync(store).filter((entry) => entry.startsWith("workerd@"))) {
		const main = join(store, name, "node_modules/workerd/lib/main.js");
		try {
			supported.push(((await import(main)) as { compatibilityDate: string }).compatibilityDate);
		} catch {
			// Not a runtime this platform has.
		}
	}
	const pool = supported.sort()[0] ?? dates[0] ?? "";
	const current = dates.sort()[0] ?? "";
	return {
		what: "Workers' compatibility date",
		home: `${WORKERS.length} wrangler.jsonc`,
		current: new Set(dates).size === 1 ? current : `${dates.join(", ")}`,
		target: pool,
		latest: supported.sort().at(-1) ?? pool,
		held: `the oldest workerd a test or build runs supports ${pool}: tests run what production runs`,
		apply: () => {
			for (const path of WORKERS) {
				write(path, read(path).replace(/("compatibility_date":\s*")[\d-]+(")/, `$1${pool}$2`));
			}
		},
	};
}

function report(list: Row[]): number {
	const pad = (s: string, n: number) => s.padEnd(n);
	let behind = 0;
	for (const row of list) {
		const moves = row.current !== row.target;
		if (moves) behind++;
		const mark = moves ? "UPDATE" : row.current === row.latest ? "latest" : "held";
		console.log(
			`${pad(mark, 7)} ${pad(row.what, 34)} ${pad(row.current, 26)} ${moves ? `→ ${pad(row.target, 20)}` : pad("", 22)} latest ${row.latest}${row.held && row.target !== row.latest ? `  (${row.held})` : ""}`,
		);
		if (row.note) console.log(`        ${pad("", 34)} ${row.note}`);
	}
	return behind;
}

rows.push(await compatibility());
const behind = report(rows);
if (!WRITE) {
	console.log(behind === 0 ? "\nnothing to update" : `\n${behind} to update: pnpm update:latest`);
	process.exit(0);
}

for (const row of rows) if (row.current !== row.target) row.apply?.();
const run = (command: string, args: string[]) => {
	console.log(`\n$ ${command} ${args.join(" ")}`);
	const result = spawnSync(command, args, { cwd: ROOT, stdio: "inherit" });
	if (result.status !== 0) {
		console.error(
			`update: ${command} ${args.join(" ")} failed; the changes are in place to look at`,
		);
		process.exit(1);
	}
};
// A lockfile holding a release the age now refuses — the age raised, or a
// version moved back — is checked before it is re-resolved, and refused: it
// is resolved afresh instead, every release in it a week old.
console.log("\n$ pnpm install");
const installed = spawnSync("pnpm", ["install"], { cwd: ROOT, encoding: "utf8" });
process.stdout.write(installed.stdout ?? "");
process.stderr.write(installed.stderr ?? "");
if (installed.status !== 0) {
	const said = `${installed.stdout}${installed.stderr}`;
	// pnpm says it two ways: a release in the lockfile too new, or none old enough to match.
	if (!/MINIMUM_RELEASE_AGE_VIOLATION|NO_MATURE_MATCHING_VERSION/.test(said)) {
		console.error("update: pnpm install failed; the changes are in place to look at");
		process.exit(1);
	}
	run("pnpm", ["clean", "--lockfile"]);
	run("pnpm", ["install"]);
}
// pnpm writes the workspace file in its own style: put back in the project's.
run("pnpm", [
	"exec",
	"oxfmt",
	"pnpm-workspace.yaml",
	"package.json",
	"containers/daily/base-images.json",
]);
// A newer ruff may format differently, or fix what it newly finds: let it,
// and leave what it cannot fix to `pnpm verify` to say.
if (rows.some((row) => row.what === "ruff" && row.current !== row.target)) {
	run("sh", ["scripts/ruff.sh", "--fix"]);
}
// The runtime may have moved with wrangler: the date follows what is now installed.
const date = await compatibility();
if (date.current !== date.target) date.apply?.();
run("node", ["--experimental-strip-types", "scripts/check-versions.ts"]);
if (!process.argv.includes("--no-verify")) run("pnpm", ["verify"]);
const image = rows.some((row) => row.home.includes("Dockerfile") && row.current !== row.target);
console.log(
	[
		"\nupdated.",
		image
			? "The daily job's image changed: build it, push it, and deploy (containers/daily/)."
			: "",
		rows.some((row) => row.what === "DuckDB" && row.current !== row.target)
			? "DuckDB's pin moved: brew upgrade duckdb."
			: "",
		rows.some((row) => row.what === "Node" && row.current !== row.target)
			? "Node moved: the next `node` installs it (Vite+)."
			: "",
	]
		.filter(Boolean)
		.join("\n"),
);
