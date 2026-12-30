/**
 * Updating a deployment to another release (UPDATE_STEP_IDS), through
 * Cloudflare's API alone as installing is (steps.ts), and as carefully as
 * scripts/deploy.ts deploys plovent-test: nothing that serves changes until
 * the new Workers have answered, and the old can be put back until the
 * streams they wrote to are let go. Every step can be run again, and an
 * update looks at the account before it changes anything, so one refused
 * leaves the deployment as it was.
 *
 * What a release changes, and how each is carried over:
 * - The Workers' code and bindings: uploaded as versions, asked through a
 *   version override while the old ones serve, then deployed, and put back
 *   if they stop answering. A release that adds or removes a Durable Object
 *   class can't be a version (Cloudflare refuses one), so its edge Worker is
 *   deployed whole, unchecked first.
 * - A table's columns: a stream's are fixed when it's made, so a new stream,
 *   sink and pipeline, named by the columns (tablePartsOf), are made beside
 *   the old, writing to the same table, widened to the new columns (as kept
 *   tables are, history.ts). The old go once the Workers no longer write to
 *   them and what they hold has been written: `DRAIN_MS` after the switch.
 *   Making before letting go needs room for the new beside the old, which
 *   the survey checks against Cloudflare's limit.
 * - What the deployment was given rather than released: its project token,
 *   PROJECTS and every other plain value as it is now (the person's to
 *   change), and its secrets, which an upload keeps (`keep_bindings`). Only
 *   values and secrets the release adds are made.
 * - Queues, auth's migrations (which only add), the bucket's lifecycle
 *   rules, workflows, queue consumers and the schedule: added or set as the
 *   release says, by the install's own steps.
 * - The daily job's image: rolled out where it changed.
 *
 * Any release may follow any: an older one is gone back to the same way.
 */

import {
	DEPLOYMENT_TAG,
	isTableStream,
	partsOf,
	releaseOfTags,
	releaseTag,
	tablePartsOf,
} from "../install.ts";
import { catalogOf, notOurs } from "./history.ts";
import { filled, type WorkerBundle } from "./release.ts";
import { ApiError, type Rest, rest } from "./rest.ts";
import {
	AUTH_SECRETS,
	type Binding,
	bucket,
	checks,
	consume,
	consumeDestinations,
	consumeEvaluations,
	daily,
	DEAD_LETTERS_CONSUMER,
	EDGE_SECRETS,
	fillOf,
	FixFirst,
	idNamed,
	type Metadata,
	NeedsYou,
	queue,
	schedule,
	sent,
	type StepContext,
	tables,
	TABLES_SECRETS,
	tablesPolicies,
	upload,
	URGENT_CONSUMER,
	uploadOf,
	type UploadOptions,
	WaitUntil,
	whereKept,
} from "./steps.ts";

/** Streams, sinks and pipelines an account may hold, each (Basin's limits). */
const PIPELINES_LIMIT = 20;
/**
 * How long the old streams are kept after the new Workers take all traffic:
 * Durable Objects run their old code up to five minutes on (the edge
 * Worker's `code_update_strategy`), still writing to them, and a sink writes
 * what it holds every five minutes (steps.ts's ROLL_SECONDS); then a margin.
 */
export const DRAIN_MS = 15 * 60_000;
/** How long new versions may take to answer, before or after taking traffic. */
const ANSWER_MS = 5 * 60_000;
/** How often they're asked meanwhile. */
const ASK_EVERY_MS = 15_000;

/** JSON with each object's keys in order, so two values that are the same read the same. */
const canonical = (value: unknown): string =>
	JSON.stringify(value, (_, one: unknown) =>
		one && typeof one === "object" && !Array.isArray(one)
			? Object.fromEntries(Object.entries(one).sort(([a], [b]) => a.localeCompare(b)))
			: one,
	);

/** The engine's clock, where the step was handed one. */
const clockOf = (context: StepContext) => context.now ?? Date.now;

/** The two Workers, as an update speaks of them. */
type Worker = "edge" | "auth";

/** What an update found, and how far it has got: kept as it goes, as an install's `Made` is. */
export interface Updating {
	/** The release it ran, where its tags said. */
	from?: string;
	/** The release it goes to. */
	to: string;
	/** The version each Worker served before, to put back. */
	before: Record<Worker, string>;
	/** Each table's stream as the edge Worker wrote to it, by its binding: id, and name where found. */
	bound: Record<string, { id: string; name?: string }>;
	/**
	 * The values each Worker was given that it keeps as they are, its plain
	 * and JSON bindings: those no release shipped, or every one where the
	 * release can't say what releases shipped.
	 */
	values: Record<Worker, Binding[]>;
	/** The settings kept because the person set them, by name, where the release could tell. */
	customized?: string[];
	/** Secrets each Worker lacks that its release needs. */
	missing: Record<Worker, string[]>;
	/** Workers whose workers.dev address is off, which can't be asked before they serve. */
	unreachable: Worker[];
	/** A Durable Object class added or removed: the edge Worker deployed whole, as a version can't be. */
	whole: boolean;
	/** The new versions, uploaded. */
	versions?: Partial<Record<Worker, string>>;
	/** The new versions deployed beside the old at none of the traffic, so an override reaches them. */
	staged?: boolean;
	/** When the new versions began being asked, before taking traffic. */
	asking?: number;
	/** When they took all of it. */
	switched?: number;
	/** When they last answered, having taken it. */
	answered?: number;
	/** The daily job's new image, set on its application. */
	imageSet?: boolean;
	rolledOut?: boolean;
	/** Streams let go, by name, as each goes. */
	gone?: string[];
	/** When it made the tables token it needed, which Cloudflare takes a moment to accept. */
	tokenAt?: number;
}

interface Script {
	id: string;
	tags?: string[] | null;
	exports?: Record<string, { type?: string; state?: string }> | null;
}

/** The Durable Object classes a Worker's exports declare, deleted ones left out. */
const classesOf = (exports: unknown) =>
	Object.entries((exports ?? {}) as NonNullable<Script["exports"]>)
		.filter(([, one]) => one.type === "durable-object" && one.state !== "deleted")
		.map(([name]) => name)
		.sort()
		.join(",");

/** The version a Worker serves whole, refused where a gradual deployment is part way. */
async function serving(api: Rest, script: string) {
	const { deployments } = await api.get<{
		deployments: { versions: { version_id: string; percentage: number }[] }[];
	}>(`/workers/scripts/${script}/deployments`);
	const versions = deployments[0]?.versions ?? [];
	const [only] = versions;
	if (versions.length !== 1 || !only)
		throw new FixFirst(
			`${script} is part way through a gradual deployment: finish it or roll it back in the dashboard, then try again`,
		);
	return only.version_id;
}

/**
 * Deploys a Worker's versions at these shares of its traffic, with how its
 * Durable Objects take new code, which a deployment carries rather than a
 * version (Cloudflare refuses it on one, as wrangler knows).
 */
const deployAt = (
	api: Rest,
	script: string,
	versions: [string, number][],
	message: string,
	strategy?: unknown,
) =>
	api.post(`/workers/scripts/${script}/deployments`, {
		strategy: "percentage",
		versions: versions.map(([version_id, percentage]) => ({ version_id, percentage })),
		annotations: { "workers/message": message },
		...(strategy ? { code_update_strategy: strategy } : {}),
	});

/** A bundle as a version takes it, and what its deployment carries instead. */
function versionOf(bundle: WorkerBundle) {
	const { code_update_strategy: strategy, ...metadata } = bundle.metadata;
	return { bundle: { ...bundle, metadata }, strategy };
}

/** How long a token just made may be refused, until Cloudflare takes it everywhere. */
const TOKEN_TAKES_MS = 2 * 60_000;

/**
 * Looks before changing anything: that this is a deployment Plovent
 * installed, whole, serving one version each, with room for the tables it
 * makes anew; and notes what it has been given, to keep.
 */
async function survey(context: StepContext) {
	const { api, install, release, made, kept, save } = context;
	if (made.updating) return;
	const parts = partsOf(install.name);
	const scripts = await api.get<Script[]>("/workers/scripts");
	const edge = scripts.find((one) => one.id === parts.worker);
	const auth = scripts.find((one) => one.id === parts.auth);
	if (!edge?.tags?.includes(DEPLOYMENT_TAG))
		throw new FixFirst(
			`${parts.worker} isn't a deployment Plovent installed, so it isn't updated from here`,
		);
	if (!auth)
		throw new FixFirst(
			`${parts.auth}, its sign-in, isn't there: install ${install.name} again to put it back`,
		);
	const before = {
		edge: await serving(api, parts.worker),
		auth: await serving(api, parts.auth),
	};

	// Room for each table made anew beside its old one, which goes only once the new serve.
	const making = release.tables.map((table) => tablePartsOf(install.name, table));
	for (const kind of ["streams", "sinks", "pipelines"] as const) {
		const held = await api.get<{ name: string }[]>(`/pipelines/v1/${kind}?per_page=100`);
		const names = new Set(held.map((one) => one.name));
		const more = making.filter(
			(one) =>
				!names.has(kind === "streams" ? one.stream : kind === "sinks" ? one.sink : one.pipeline),
		).length;
		if (held.length + more > PIPELINES_LIMIT)
			throw new FixFirst(
				`This update makes ${more} ${kind} beside the ones they replace, which go once it's done, and the account holds ${held.length} of Cloudflare's ${PIPELINES_LIMIT}: delete ${held.length + more - PIPELINES_LIMIT} it doesn't need, then try again`,
			);
	}

	const settingsOf = (script: string) =>
		api.get<{ bindings?: Binding[] }>(`/workers/scripts/${script}/settings`);
	const [edgeNow, authNow] = [await settingsOf(parts.worker), await settingsOf(parts.auth)];
	const streams = await api.get<{ id: string; name: string }[]>(
		"/pipelines/v1/streams?per_page=100",
	);
	const bound: Updating["bound"] = {};
	for (const binding of edgeNow.bindings ?? []) {
		if (binding.type !== "pipelines") continue;
		// Cloudflare names a stream's binding `pipeline`; a release names it `stream`.
		const named = binding.pipeline ?? binding.stream;
		const id = typeof named === "string" ? named : "";
		const name = streams.find((one) => one.id === id)?.name;
		if (id) bound[binding.name] = { id, ...(name ? { name } : {}) };
	}
	const valuesOf = (bindings: Binding[] | undefined) =>
		(bindings ?? []).filter((binding) => binding.type === "plain_text" || binding.type === "json");
	const now = { edge: valuesOf(edgeNow.bindings), auth: valuesOf(authNow.bindings) };
	// The project token fills whatever the release names it in.
	const token = now.edge.find((binding) => binding.name === "PROJECT_TOKEN")?.text;
	if (typeof token === "string" && token) kept.projectToken = token;
	made.subdomain =
		(await api.find<{ subdomain: string }>("/workers/subdomain"))?.subdomain ?? made.subdomain;
	// A value some release shipped, as this deployment's names fill it, was never changed: it
	// takes this release's. Any other the person set, and stays, as does every value where the
	// release can't say what it shipped.
	const fill = fillOf(context);
	const shipped = (worker: Worker, binding: Binding) => {
		const value = binding.type === "json" ? binding.json : binding.text;
		return (release.defaults?.[worker][binding.name] ?? []).some((one) => {
			try {
				return canonical(filled(one, fill)) === canonical(value);
			} catch {
				return false;
			}
		});
	};
	const values = {
		edge: now.edge.filter((binding) => !shipped("edge", binding)),
		auth: now.auth.filter((binding) => !shipped("auth", binding)),
	};

	const secretsOf = async (script: string) =>
		new Set(
			(await api.get<{ name: string }[]>(`/workers/scripts/${script}/secrets`)).map(
				(one) => one.name,
			),
		);
	const [edgeSecrets, authSecrets] = [await secretsOf(parts.worker), await secretsOf(parts.auth)];
	// The tables token the Worker reads and writes with is the install's, which retiring
	// tokens counts on (`retire`): one lost isn't made again here.
	const lost = TABLES_SECRETS.filter((name) => !edgeSecrets.has(name));
	if (lost.length > 0)
		throw new FixFirst(
			`${parts.worker} has lost ${lost.join(" and ")}, its tables' token, which only installing makes: install ${install.name} again, keeping its data`,
		);
	const missing = {
		edge: Object.keys(EDGE_SECRETS).filter((name) => !edgeSecrets.has(name)),
		auth: Object.keys(AUTH_SECRETS).filter((name) => !authSecrets.has(name)),
	};

	const unreachable: Worker[] = [];
	for (const [worker, script] of [
		["edge", parts.worker],
		["auth", parts.auth],
	] as const) {
		const route = await api.find<{ enabled?: boolean }>(`/workers/scripts/${script}/subdomain`);
		if (route?.enabled === false) unreachable.push(worker);
	}
	if (unreachable.includes("edge"))
		throw new FixFirst(
			`${parts.worker}'s workers.dev address is off, which the update asks before and after it deploys: turn it on (Settings, Domains & Routes), then try again`,
		);

	// The catalog's maintenance was set up when installed, and the tags stay as installed.
	made.maintained = true;
	made.tagsNote = "an update leaves the tags as installed";
	made.updating = {
		...(releaseOfTags(edge.tags) ? { from: releaseOfTags(edge.tags) } : {}),
		to: release.version,
		before,
		bound,
		values,
		...(release.defaults
			? {
					customized: [...values.edge, ...values.auth]
						.map((binding) => binding.name)
						// Where its data is kept, which installing set, not the person.
						.filter((name) => !(name in whereKept("eu"))),
				}
			: {}),
		missing,
		unreachable,
		whole: classesOf(edge.exports) !== classesOf(release.edge.metadata.exports),
	};
	await save();
}

/** What the release adds of queues and the database's migrations, and its bucket's rules, as installing sets them. */
async function prepare(context: StepContext) {
	await bucket(context);
	await queue(context);
}

/**
 * Makes the tables token where an update needs one: a sink of a table whose
 * columns changed writes with it, and Cloudflare never shows the install's
 * again. Of the install's name, beside it, as unchanged tables' sinks still
 * write with the install's; removing the deployment removes both.
 */
function tablesTokenOf(context: StepContext) {
	return async () => {
		const { api, install, kept, mayMakeTokens, save } = context;
		if (kept.tablesToken) return;
		if (!mayMakeTokens)
			throw new NeedsYou(
				"A table's columns changed, and its new stream writes with a token of its own: Cloudflare asks you to let Plovent make it",
			);
		const token = await api.post<{ id: string; value: string }>("/tokens", {
			name: partsOf(install.name).tablesToken,
			policies: await tablesPolicies(api),
		});
		kept.tablesToken = token.value;
		(context.made.updating as Updating).tokenAt = clockOf(context)();
		await save();
	};
}

/**
 * Each table's stream, sink and pipeline, as installing makes them: those
 * whose columns are unchanged are found by their names, and those changed
 * are made anew, their tables carried on. Before any is made, every changed
 * table is checked to be one its new sink can carry on.
 */
async function updateTables(context: StepContext) {
	const { api, install, release, made, fetch } = context;
	const withToken = { ...context, tablesToken: tablesTokenOf(context) };
	const parts = partsOf(install.name);
	const changing = [];
	for (const table of release.tables)
		if (!made.streams[table.binding]) {
			const names = tablePartsOf(install.name, table);
			if (!(await idNamed(api, "sinks", names.sink))) changing.push(table);
		}
	if (changing.length > 0 && !made.keeping?.length) {
		await withToken.tablesToken();
		const clock = clockOf(context);
		let catalog;
		try {
			catalog = await catalogOf(
				rest(context.kept.tablesToken ?? "", api.accountId, fetch),
				parts.bucket,
			);
		} catch (error) {
			// Refused by a token made a moment ago, as Cloudflare does until it has taken it.
			const made_ = made.updating?.tokenAt;
			if (
				error instanceof ApiError &&
				(error.status === 401 || error.status === 403) &&
				made_ !== undefined &&
				clock() - made_ < TOKEN_TAKES_MS
			)
				throw new WaitUntil("The tables' new token isn't taken yet", clock() + 10_000);
			throw error;
		}
		for (const table of changing) {
			const found = await catalog.find(table.namespace, table.table);
			const why = found && notOurs(table, found);
			if (why)
				throw new FixFirst(
					`This release changes ${table.namespace}.${table.table} in a way it can't carry on (${why}), so nothing was changed: a release that retypes a column needs a new table`,
				);
		}
	}
	await tables(withToken);
}

/** The values and secrets a Worker's upload takes: its own kept, and what the release adds made. */
async function optionsOf(context: StepContext, worker: Worker): Promise<UploadOptions> {
	const { kept, made } = context;
	const updating = made.updating as Updating;
	const secrets: Record<string, string> = {};
	for (const name of updating.missing[worker]) {
		const make = (worker === "edge" ? EDGE_SECRETS : AUTH_SECRETS)[name];
		if (!make) continue;
		// Kept as made, so a retry binds the same.
		kept.secrets ??= {};
		kept.secrets[name] ??= make();
		secrets[name] = kept.secrets[name];
	}
	return { secrets, keep: updating.values[worker] };
}

/**
 * Whether a Worker's address answers as `want` says, a status or a test of
 * one: through `override`, the version not yet serving.
 */
async function answers(
	context: StepContext,
	url: string,
	want: number | ((status: number) => boolean),
	override?: { script: string; version: string },
) {
	// Called on its own: Workers' fetch refuses to be called as another object's method.
	const { fetch } = context;
	const response = await fetch(url, {
		redirect: "manual",
		...(override
			? {
					headers: {
						"Cloudflare-Workers-Version-Overrides": `${override.script}="${override.version}"`,
					},
				}
			: {}),
	}).catch(() => null);
	if (!response) return false;
	return typeof want === "number" ? response.status === want : want(response.status);
}

/**
 * The new Workers, put up as carefully as Cloudflare lets: uploaded as
 * versions serving nothing, asked through an override until they answer,
 * then given all the traffic and asked again; not answering, the old are
 * put back and the update stops, the old streams still there for them.
 */
async function updateWorkers(context: StepContext) {
	const clock = clockOf(context);
	const { api, install, release, made, save } = context;
	const updating = made.updating as Updating;
	const parts = partsOf(install.name);
	const scripts: Record<Worker, string> = { edge: parts.worker, auth: parts.auth };
	const asVersions = { edge: versionOf(release.edge), auth: versionOf(release.auth) };
	const bundles = { edge: asVersions.edge.bundle, auth: asVersions.auth.bundle };
	const message = `Plovent ${release.version}${updating.from ? `, from ${updating.from}` : ""}`;
	const fill = fillOf(context);

	if (!updating.switched) {
		for (const worker of ["auth", "edge"] as const) {
			if (updating.versions?.[worker] || (worker === "edge" && updating.whole)) continue;
			const { form } = await uploadOf(context, bundles[worker], scripts[worker], {
				...(await optionsOf(context, worker)),
				annotations: { "workers/message": message, "workers/tag": release.version },
			});
			try {
				const version = await sent(() =>
					api.form<{ id: string }>("POST", `/workers/scripts/${scripts[worker]}/versions`, form),
				);
				updating.versions = { ...updating.versions, [worker]: version.id };
			} catch (error) {
				// A Durable Object class the survey didn't see change: then it's deployed whole.
				if (
					worker === "edge" &&
					error instanceof ApiError &&
					error.status === 400 &&
					/durable object|migration|class/iu.test(error.message)
				)
					updating.whole = true;
				else throw error;
			}
			await save();
		}
		const versions = updating.versions ?? {};
		if (!updating.staged) {
			for (const worker of ["auth", "edge"] as const) {
				const version = versions[worker];
				if (version)
					await deployAt(
						api,
						scripts[worker],
						[
							[version, 0],
							[updating.before[worker], 100],
						],
						`${message}: checking`,
						asVersions[worker].strategy,
					);
			}
			updating.staged = true;
			updating.asking = clock();
			await save();
		}
		// Asked while the old serve: the edge Worker as the install's checks ask it; auth at its own
		// address, which sends everything on to the deployment's (it signs in through the edge
		// Worker), so answering at all without failing is what's asked of it there.
		const asks: [Worker, string, number | ((status: number) => boolean)][] = [
			["edge", `${fill.url}/v0/openapi.json`, 200],
			[
				"auth",
				`https://${parts.auth}.${made.subdomain}.workers.dev/api/auth/jwks`,
				(status) => status < 500,
			],
		];
		for (const [worker, url, want] of asks) {
			const version = versions[worker];
			if (!version || updating.unreachable.includes(worker)) continue;
			if (await answers(context, url, want, { script: scripts[worker], version })) continue;
			if (clock() - (updating.asking ?? 0) < ANSWER_MS)
				throw new WaitUntil(
					`${scripts[worker]}'s new version doesn't answer yet`,
					clock() + ASK_EVERY_MS,
				);
			// Never served: the old serve on, alone, and trying again uploads anew.
			await putBack(context, message);
			throw new FixFirst(
				`${scripts[worker]}'s new version didn't answer in five minutes, so the old one serves on and nothing else changed. Try again, or ask for help with the release`,
			);
		}
		for (const worker of ["auth", "edge"] as const) {
			const version = versions[worker];
			if (version)
				await deployAt(
					api,
					scripts[worker],
					[[version, 100]],
					message,
					asVersions[worker].strategy,
				);
			else if (worker === "edge" && updating.whole)
				await upload(context, release.edge, parts.worker, await optionsOf(context, "edge"));
		}
		updating.switched = clock();
		await save();
	}

	// Serving now: asked again, and put back where it stops answering.
	if (!updating.answered) {
		const answered =
			(await answers(context, `${fill.url}/v0/openapi.json`, 200)) &&
			(await answers(context, `${fill.url}/v0`, 401)) &&
			(await answers(context, `${fill.authUrl}/api/auth/jwks`, 200));
		if (!answered) {
			if (clock() - updating.switched < ANSWER_MS)
				throw new WaitUntil(`${install.name} doesn't answer yet`, clock() + ASK_EVERY_MS);
			const back = await putBack(context, message);
			throw new FixFirst(
				back
					? `${install.name} stopped answering on the new release, so the old one is back, on the tables it wrote to. Try again, or ask for help with the release`
					: `${install.name} stopped answering on the new release, which changed its Durable Objects, so Cloudflare can't put the old one back: ask for help with the release`,
			);
		}
		updating.answered = clock();
		await save();
	}

	// What a version doesn't carry: workflows, the queues' consumers, the schedule, the release's tag.
	const metadata = filled(release.edge.metadata, fill) as Metadata;
	for (const binding of metadata.bindings ?? []) {
		if (binding.type !== "workflow" || typeof binding.workflow_name !== "string") continue;
		if (made.workflows.includes(binding.workflow_name)) continue;
		await api.put(`/workflows/${binding.workflow_name}`, {
			script_name: parts.worker,
			class_name: binding.class_name,
		});
		made.workflows.push(binding.workflow_name);
		await save();
	}
	await consume(api, made.ingestQueueId, parts.worker, {
		dead_letter_queue: parts.ingestDeadLetters,
		settings: { batch_size: 100, max_retries: 20, max_wait_time_ms: 1000 },
	});
	// An install made before the urgent queue has it from `prepare`, and its consumer here.
	if (made.urgentQueueId)
		await consume(api, made.urgentQueueId, parts.worker, URGENT_CONSUMER(parts));
	// Set again where it was made before dead letters waited an hour between tries.
	await consume(api, made.deadLettersId, parts.worker, DEAD_LETTERS_CONSUMER, true);
	// A deployment made before the destinations queue had dead letters has their queue from
	// `prepare`; its consumer is set here, and the queue's own set again to name it.
	await consumeEvaluations(context);
	await consumeDestinations(context);
	await schedule(context);
	const tags = (await api.get<Script[]>("/workers/scripts")).find(
		(one) => one.id === parts.worker,
	)?.tags;
	const own = releaseTag("");
	try {
		await api.patch(`/workers/scripts/${parts.worker}/script-settings`, {
			tags: [
				...(tags ?? [DEPLOYMENT_TAG]).filter((one) => !one.startsWith(own)),
				releaseTag(release.version),
			],
		});
	} catch (error) {
		// Only what the account's screen reads to offer the next update: it goes on without.
		if (error instanceof ApiError && error.passing) throw error;
	}
}

/**
 * Puts the versions that served before back, alone: whether Cloudflare
 * would, as it won't past a Durable Object class added or removed. The new
 * versions are forgotten, so trying again uploads them anew.
 */
async function putBack(context: StepContext, message: string) {
	const { api, install, made, save } = context;
	const updating = made.updating as Updating;
	const parts = partsOf(install.name);
	let back = true;
	for (const [worker, script] of [
		["auth", parts.auth],
		["edge", parts.worker],
	] as const) {
		try {
			await deployAt(api, script, [[updating.before[worker], 100]], `${message}: put back`);
		} catch (error) {
			if (error instanceof ApiError && error.passing) throw error;
			back = false;
		}
	}
	delete updating.versions;
	delete updating.staged;
	delete updating.asking;
	delete updating.switched;
	await save();
	return back;
}

/** The daily job: its application and Durable Object found, and its image rolled out where it changed. */
async function updateDaily(context: StepContext) {
	const { api, release, made, save } = context;
	const updating = made.updating as Updating;
	await daily(context);
	if (updating.rolledOut) return;
	const id = made.applicationId;
	const application = await api.get<{ configuration?: { image?: string } }>(
		`/containers/applications/${id}`,
	);
	if (application.configuration?.image !== release.image && !updating.imageSet) {
		await api.patch(`/containers/applications/${id}`, { configuration: { image: release.image } });
		updating.imageSet = true;
		await save();
	}
	// As `wrangler deploy` rolls a changed image out: to every instance, as each finishes its work.
	if (updating.imageSet)
		await api.post(`/containers/applications/${id}/rollouts`, {
			description: `Plovent ${release.version}`,
			strategy: "rolling",
			kind: "full_auto",
			step_percentage: 100,
			target_configuration: { image: release.image },
		});
	updating.rolledOut = true;
	await save();
}

/**
 * The streams the new tables replaced, with their sinks and pipelines, once
 * nothing writes to them and what they held is written: only those the edge
 * Worker wrote to before, named as an install names its own.
 */
async function tidy(context: StepContext) {
	const clock = clockOf(context);
	const { api, install, made, save } = context;
	const updating = made.updating as Updating;
	const now = new Set(Object.values(made.streams));
	const old = Object.values(updating.bound).filter(
		(one): one is { id: string; name: string } =>
			!now.has(one.id) &&
			one.name !== undefined &&
			isTableStream(one.name, install.name) &&
			!updating.gone?.includes(one.name),
	);
	const at = (updating.switched ?? 0) + DRAIN_MS;
	if (old.length > 0 && clock() < at)
		throw new WaitUntil("The old streams are draining into their tables", at);
	for (const stream of old) {
		const pipeline = await idNamed(api, "pipelines", `${stream.name}_pipeline`);
		if (pipeline) await gone(api, `/pipelines/v1/pipelines/${pipeline}`);
		const sink = await idNamed(api, "sinks", `${stream.name}_sink`);
		if (sink) await gone(api, `/pipelines/v1/sinks/${sink}`);
		await gone(api, `/pipelines/v1/streams/${stream.id}`);
		updating.gone = [...(updating.gone ?? []), stream.name];
		await save();
	}
	await retire(context);
}

/** Deletes what may be gone already. */
async function gone(api: Rest, path: string) {
	try {
		await api.delete(path);
	} catch (error) {
		if (!(error instanceof ApiError && error.missing)) throw error;
	}
}

/**
 * The tables tokens updates made that no sink writes with any more. Which a
 * sink writes with Cloudflare doesn't say, but an update makes its token
 * just before its sinks: a sink writes with the newest of the deployment's
 * made before it. The oldest, the install's, stays whatever its sinks: the
 * Worker reads and writes the tables with it, and the catalog's
 * maintenance runs with it. Where the sign-in can't list tokens, they wait
 * for the next update.
 */
async function retire({ api, install }: StepContext) {
	const parts = partsOf(install.name);
	let tokens: { id: string; name: string; issued_on?: string }[];
	try {
		tokens = await api.all("/tokens");
	} catch (error) {
		if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return;
		throw error;
	}
	const ours = tokens
		.filter((one) => one.name === parts.tablesToken && one.issued_on)
		.sort((a, b) => Date.parse(a.issued_on ?? "") - Date.parse(b.issued_on ?? ""));
	const [first] = ours;
	if (!first || ours.length < 2) return;
	const sinks = await api.get<{ name: string; created_at?: string }[]>(
		"/pipelines/v1/sinks?per_page=100",
	);
	const writing = new Set([first.id]);
	for (const sink of sinks) {
		if (!sink.name.endsWith("_sink") || !sink.created_at) continue;
		if (!isTableStream(sink.name.slice(0, -"_sink".length), install.name)) continue;
		const made = Date.parse(sink.created_at);
		const writer = ours.findLast((one) => Date.parse(one.issued_on ?? "") <= made);
		if (writer) writing.add(writer.id);
	}
	for (const token of ours) if (!writing.has(token.id)) await gone(api, `/tokens/${token.id}`);
}

export const UPDATE_STEPS = {
	survey,
	prepare,
	tables: updateTables,
	workers: updateWorkers,
	daily: updateDaily,
	checks,
	tidy,
} satisfies Record<string, (context: StepContext) => Promise<void>>;
