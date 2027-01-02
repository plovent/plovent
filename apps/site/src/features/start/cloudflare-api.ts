/**
 * Cloudflare itself, for the sign-in flow: its OAuth clients (Authorization
 * Code with PKCE, the client's secret sent by HTTP Basic) and the API calls
 * that say who signed in and what each of their accounts holds. Checked
 * against Cloudflare's docs on 2026-10-22: fundamentals/oauth, the
 * accounts, memberships and Workers scripts references.
 *
 * Installing runs in a Durable Object of its own (installer/installs.ts),
 * once a preflight here has found the account can hold a deployment.
 */

import {
	CaptureRefused,
	type Cloudflare,
	CloudflareError,
	InstallRefused,
	type Grant,
	mayMakeTokens,
	NeedsWorkersPaid,
	SignInLapsed,
	type Taken,
} from "./cloudflare.ts";
import type { Traffic } from "./estimate.ts";
import {
	DEPLOYMENT_TAG,
	finished,
	type Install,
	partsOf,
	releaseOfTags,
	tablePartsOf,
} from "./install.ts";
import type { SignIn } from "./installer/grant.ts";
import { DASH, revoke, TokenError, tokensFrom } from "./installer/oauth.ts";
import { serveCapture } from "./installer/capture.ts";
import { latestRelease, type Release, releaseAt } from "./installer/release.ts";
import { ApiError, rest } from "./installer/rest.ts";
import {
	bucketTagged,
	databaseTagged,
	TAG,
	type Tagged,
	tagsOf,
	untaggable,
} from "./installer/tags.ts";
import { type Account, type Deployment, LOCATIONS, type Location, type Person } from "./journey.ts";
import { randomToken } from "./seal.ts";

const API = "https://api.cloudflare.com/client/v4";

/** Cloudflare's v4 envelope. */
interface Envelope<T> {
	success: boolean;
	result: T;
	errors?: { code: number; message: string }[];
}

type Fetch = typeof fetch;

/** An install's Durable Object, as the site's Worker reaches it (installer/installs.ts). */
interface InstallStub {
	start(input: {
		id: string;
		accountId: string;
		name: string;
		location: Location;
		release: string;
		by: string;
		kept: { bucket: boolean; database: boolean };
		signIn: SignIn & { mayMakeTokens: boolean };
	}): Promise<void>;
	update(input: {
		id: string;
		accountId: string;
		name: string;
		location: Location;
		release: string;
		by: string;
		signIn: SignIn & { mayMakeTokens: boolean };
	}): Promise<void>;
	removeDeployment(input: {
		id: string;
		accountId: string;
		name: string;
		release: string;
		by: string;
		data: boolean;
		signIn: SignIn & { mayMakeTokens: boolean };
	}): Promise<void>;
	progress(accountId: string, by: string): Promise<Install | null>;
	carryOn(
		accountId: string,
		by: string,
		signIn: SignIn & { mayMakeTokens: boolean },
	): Promise<boolean>;
	revealAdminToken(accountId: string, by: string): Promise<string | null>;
	ownerLink(
		accountId: string,
		by: string,
		email: string,
	): Promise<{ url: string } | { error: string } | null>;
	remove(
		accountId: string,
		by: string,
		signIn: SignIn & { mayMakeTokens: boolean },
	): Promise<boolean>;
	giveWay(accountId: string): Promise<boolean>;
}

/** The installs begun in one account, each with its name (installer/install-list.ts). */
interface InstallListStub {
	entries(): Promise<ListedInstall[]>;
	claim(entry: ListedInstall): Promise<ListedInstall | null>;
	drop(gone: readonly string[]): Promise<void>;
}

export interface ListedInstall {
	id: string;
	/** The person who began it. */
	by: string;
	name: string;
	/**
	 * When it was listed, before the account was looked at and its object
	 * started: until the object says where it stands, one listed a moment ago
	 * is starting, not gone.
	 */
	starting?: number;
}

/** How long one listed may take to start: the look at the account, a few dozen calls. */
const STARTING_MS = 2 * 60_000;

/** The installs' namespace, their lists', and where releases are published. */
export interface Installer {
	namespace: { idFromName(name: string): unknown; get(id: unknown): InstallStub };
	lists: { idFromName(name: string): unknown; get(id: unknown): InstallListStub };
	/** `RELEASES_URL`: each release under its version, and `latest.json` naming the newest. */
	release: string;
}

/** What of a grant an install holds: not what it may do, which its steps find out. */
const signInOf = ({ token, expiresAt, refreshToken }: Grant): SignIn => ({
	token,
	expiresAt,
	...(refreshToken ? { refreshToken } : {}),
});

/**
 * The days of traffic an estimate reads: a week, which every plan's
 * analytics keeps, and whose weekdays and weekend average out.
 */
const TRAFFIC_DAYS = 7;

/**
 * Each zone's page views and visits over the days, busiest first, one query
 * for the account: account analytics' `httpRequestsOverviewAdaptiveGroups`,
 * by `zoneTag` (its fields, filters and order read from Cloudflare's schema,
 * 2026-11-01).
 */
const TRAFFIC_QUERY = `query Traffic($account: String!, $since: Date!, $until: Date!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      httpRequestsOverviewAdaptiveGroups(
        limit: 50
        filter: { date_geq: $since, date_lt: $until }
        orderBy: [sum_pageViews_DESC]
      ) {
        sum { pageViews visits }
        dimensions { zoneTag }
      }
    }
  }
}`;

/**
 * Each zone's successful HTML responses over the days, by the verified bot
 * that asked for them, if one did: AI and search crawlers, monitors, link
 * previews (`verifiedBotCategory`, on every plan; bot scores need Bot
 * Management, which most accounts lack). Its own query, so a plan that
 * refuses it costs only the split. On plovent-test's account, 2026-11-01,
 * 46% of a week's HTML responses were verified bots', most of them AI
 * crawlers; Cloudflare's page views count them.
 */
const BOT_QUERY = `query Bots($account: String!, $since: Date!, $until: Date!) {
  viewer {
    accounts(filter: { accountTag: $account }) {
      httpRequestsAdaptiveGroups(
        limit: 10000
        filter: { date_geq: $since, date_lt: $until, edgeResponseContentTypeName: "html", edgeResponseStatus: 200 }
      ) {
        count
        dimensions { zoneTag verifiedBotCategory }
      }
    }
  }
}`;

interface TrafficAnswer {
	data?: {
		viewer?: {
			accounts?: Array<{
				httpRequestsOverviewAdaptiveGroups?: Array<{
					sum: { pageViews: number; visits?: number };
					dimensions: { zoneTag: string };
				}>;
				httpRequestsAdaptiveGroups?: Array<{
					count: number;
					dimensions: { zoneTag: string; verifiedBotCategory?: string | null };
				}>;
			}>;
		};
	};
	errors?: unknown[];
}

/** Streams, sinks and pipelines an account may hold, each (Basin's limits). */
const PIPELINES_LIMIT = 20;

/** Times Cloudflare is asked to revoke a grant no run took, where it doesn't agree at once. */
const REVOKE_TRIES = 3;

/** How many of a list are asked for at a time, and the most pages read of one. */
const PER_PAGE = 50;
const MOST_PAGES = 40;

export function cloudflareApi(
	options: { clientId: string; clientSecret: string; installer?: Installer | undefined },
	fetcher: Fetch = fetch,
	now: () => number = Date.now,
): Cloudflare {
	const installer = () => {
		if (!options.installer)
			throw new CloudflareError(
				"Installing from here isn't set up yet. Until it is, your coding agent or the docs can set Plovent up.",
			);
		return options.installer;
	};
	const installs = (installId: string) => {
		const { namespace } = installer();
		return namespace.get(namespace.idFromName(installId));
	};
	const listOf = (accountId: string) => {
		const { lists } = installer();
		return lists.get(lists.idFromName(accountId));
	};
	/** The newest release's own URL, which a run keeps to its end (`latestRelease`). */
	const newest = async () => (await latestRelease(installer().release, fetcher)).url;
	const call = async <T>(token: string, path: string): Promise<T> => {
		const response = await fetcher(`${API}${path}`, {
			headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
		});
		const body = (await response.json().catch(() => null)) as Envelope<T> | null;
		if (!response.ok || !body?.success) {
			const message =
				body?.errors?.[0]?.message ?? `Cloudflare answered ${response.status} for ${path}`;
			// 9109: "Invalid access token", as Cloudflare answers a revoked or lapsed one.
			if (response.status === 401 || body?.errors?.[0]?.code === 9109)
				throw new SignInLapsed(message);
			throw new CloudflareError(message);
		}
		return body.result;
	};
	/** Whether one listed, whose object says nothing of it yet, is still starting. */
	const starting = (entry: ListedInstall) =>
		entry.starting !== undefined && now() - entry.starting < STARTING_MS;
	/**
	 * Holds a deployment's name for an install, an update or a removal while
	 * it's unfinished: no other here may take it, as each finds what it makes
	 * by name. One that ended lets go of it. One listed a moment ago, its
	 * object not started yet, holds it too, so two begun at once can't both
	 * run. And an update or a removal that stopped gives way to a new one
	 * (`supersedes`), which looks at the account afresh, by the release it
	 * begins with; an install never does, as what it made is its own to
	 * carry on or remove.
	 */
	const claim = async (
		accountId: string,
		entry: Omit<ListedInstall, "starting">,
		supersedes = false,
	) => {
		const list = listOf(accountId);
		for (;;) {
			const holder = await list.claim({ ...entry, starting: now() });
			if (!holder) return list;
			const held = await installs(holder.id).progress(accountId, holder.by);
			const code = holder.by === entry.by ? "unfinished" : "unfinished-other";
			if (!held && starting(holder))
				throw new InstallRefused(code, `${entry.name} is being started`);
			if (
				held &&
				!finished(held) &&
				!(supersedes && (await installs(holder.id).giveWay(accountId)))
			)
				throw new InstallRefused(
					code,
					held.update
						? `${entry.name} is being updated`
						: held.removal
							? `${entry.name} is being removed`
							: `An unfinished install here is named ${entry.name}`,
				);
			await list.drop([holder.id]);
		}
	};
	/** Every page of a list Cloudflare gives a page at a time, as a person's accounts. */
	const all = async <T>(token: string, path: string): Promise<T[]> => {
		const found: T[] = [];
		for (let page = 1; page <= MOST_PAGES; page++) {
			const some = await call<T[]>(token, `${path}?per_page=${PER_PAGE}&page=${page}`);
			found.push(...some);
			// A page short of full is the last.
			if (some.length < PER_PAGE) break;
		}
		return found;
	};
	/** A call whose failure means "Cloudflare won't say", not an error to show. */
	const maybe = async <T>(token: string, path: string): Promise<T | null> =>
		call<T>(token, path).catch(() => null);

	const deploymentsOf = async (token: string, accountId: string): Promise<Deployment[]> => {
		const scripts = await maybe<{ id: string; tags?: string[] | null }[]>(
			token,
			`/accounts/${accountId}/workers/scripts?tags=${encodeURIComponent(`${DEPLOYMENT_TAG}:yes`)}`,
		);
		if (!scripts?.length) return [];
		const subdomain = await maybe<{ subdomain: string }>(
			token,
			`/accounts/${accountId}/workers/subdomain`,
		);
		return scripts.map((script) => {
			const release = releaseOfTags(script.tags);
			return {
				name: script.id,
				url: subdomain
					? `https://${script.id}.${subdomain.subdomain}.workers.dev`
					: `https://dash.cloudflare.com/${accountId}/workers/services/view/${script.id}`,
				...(release ? { release } : {}),
			};
		});
	};

	return {
		authorizeUrl: ({ state, challenge, redirectUri, scopes }) =>
			`${DASH}/oauth2/auth?${new URLSearchParams({
				response_type: "code",
				client_id: options.clientId,
				redirect_uri: redirectUri,
				scope: scopes.join(" "),
				state,
				code_challenge: challenge,
				code_challenge_method: "S256",
			})}`,

		exchange: async ({ code, verifier, redirectUri }): Promise<Grant> => {
			try {
				return await tokensFrom(
					options,
					{
						grant_type: "authorization_code",
						code,
						redirect_uri: redirectUri,
						code_verifier: verifier,
					},
					fetcher,
					now(),
				);
			} catch (error) {
				if (error instanceof TokenError) throw new CloudflareError(error.message);
				throw error;
			}
		},

		letGo: async (grant) => {
			// A refresh token takes the tokens it made with it; a grant that can't renew has its token alone.
			const [token, hint] = grant.refreshToken
				? ([grant.refreshToken, "refresh_token"] as const)
				: ([grant.token, "access_token"] as const);
			// There is nowhere here to keep it for later, so Cloudflare busy is asked again at once.
			for (let tries = 0; tries < REVOKE_TRIES; tries++)
				if (await revoke(options, token, fetcher, hint)) return;
		},

		person: async (token): Promise<Person> => {
			const user = await call<{ id: string; email: string }>(token, "/user");
			return { id: user.id, email: user.email };
		},

		accounts: async (token): Promise<Account[]> => {
			const [accounts, memberships, release] = await Promise.all([
				all<{ id: string; name: string }>(token, "/accounts"),
				all<{ account: { id: string }; roles?: string[] }>(token, "/memberships").catch(() => null),
				// The release updates go to; where it can't be read, none is offered.
				options.installer
					? latestRelease(options.installer.release, fetcher)
							.then((one) => one.version)
							.catch(() => undefined)
					: undefined,
			]);
			return Promise.all(
				accounts.map(async (account): Promise<Account> => {
					const deployments = await deploymentsOf(token, account.id);
					const roles = memberships?.find((one) => one.account.id === account.id)?.roles;
					return {
						id: account.id,
						name: account.name,
						// Cloudflare offers third-party clients no billing scope: the installer's
						// first step finds out, before it creates anything (NeedsWorkersPaid).
						plan: "unknown",
						// Unknown roles let the person through: the installer meets Cloudflare's own answer.
						canDeploy: roles === undefined || roles.some((role) => DEPLOYING_ROLE.test(role)),
						deployments,
						...(release ? { release } : {}),
					};
				}),
			);
		},

		traffic: async (token, accountId): Promise<Traffic | null> => {
			const until = new Date(now());
			const since = new Date(until.getTime() - TRAFFIC_DAYS * 86_400_000);
			const day = (date: Date) => date.toISOString().slice(0, 10);
			const ask = (query: string) =>
				fetcher(`${API}/graphql`, {
					method: "POST",
					headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
					body: JSON.stringify({
						query,
						variables: { account: accountId, since: day(since), until: day(until) },
					}),
				})
					.then((response) => (response.ok ? (response.json() as Promise<TrafficAnswer>) : null))
					.then((answer) => (answer?.errors?.length ? null : answer?.data?.viewer?.accounts?.[0]))
					.catch(() => undefined);
			const [counted, bots, zones] = await Promise.all([
				ask(TRAFFIC_QUERY),
				ask(BOT_QUERY),
				maybe<{ id: string; name: string }[]>(
					token,
					`/zones?account.id=${encodeURIComponent(accountId)}&per_page=50`,
				),
			]);
			const groups = counted?.httpRequestsOverviewAdaptiveGroups;
			// Refused (no analytics scope, or the plan keeps fewer days), or no answer: no estimate.
			if (!groups) return null;
			// Each zone's share of HTML responses verified bots asked for; none where Cloudflare won't say.
			const html = new Map<string, { all: number; bots: number }>();
			for (const group of bots?.httpRequestsAdaptiveGroups ?? []) {
				const zone = html.get(group.dimensions.zoneTag) ?? { all: 0, bots: 0 };
				zone.all += group.count;
				if (group.dimensions.verifiedBotCategory) zone.bots += group.count;
				html.set(group.dimensions.zoneTag, zone);
			}
			return {
				days: TRAFFIC_DAYS,
				sites: groups
					.filter((group) => group.dimensions?.zoneTag && (group.sum?.pageViews ?? 0) > 0)
					.map((group) => {
						const zone = group.dimensions.zoneTag;
						const split = html.get(zone);
						return {
							zone,
							name: zones?.find((one) => one.id === zone)?.name ?? zone,
							pageViews: group.sum.pageViews,
							visits: group.sum.visits ?? 0,
							botPageViews:
								bots?.httpRequestsAdaptiveGroups === undefined
									? null
									: split && split.all > 0
										? Math.round((group.sum.pageViews * split.bots) / split.all)
										: 0,
						};
					}),
			};
		},

		update: async (grant, account, { name, by }) => {
			if (!account.deployments.some((one) => one.name === name))
				throw new CloudflareError(`${account.name} has no deployment named ${name}`);
			const id = randomToken();
			const release = await newest();
			const list = await claim(account.id, { id, by, name }, true);
			try {
				const api = rest(grant.token, account.id, fetcher);
				// Where its data is kept, as its Worker was told: where any queue the release adds goes.
				const settings = await api.get<{ bindings?: { name: string; text?: unknown }[] }>(
					`/workers/scripts/${name}/settings`,
				);
				const jurisdiction = settings.bindings?.find((one) => one.name === "JURISDICTION")?.text;
				const location =
					LOCATIONS.find((one) => one.jurisdiction !== null && one.jurisdiction === jurisdiction)
						?.id ?? "auto";
				await installs(id).update({
					id,
					accountId: account.id,
					name,
					location,
					release,
					by,
					signIn: { ...signInOf(grant), mayMakeTokens: mayMakeTokens(grant.scopes) },
				});
			} catch (error) {
				await list.drop([id]);
				throw error;
			}
			return id;
		},
		uninstall: async (grant, account, { name, data, by }) => {
			if (!account.deployments.some((one) => one.name === name))
				throw new CloudflareError(`${account.name} has no deployment named ${name}`);
			const id = randomToken();
			const release = await newest();
			const list = await claim(account.id, { id, by, name }, true);
			try {
				await installs(id).removeDeployment({
					id,
					accountId: account.id,
					name,
					release,
					by,
					data,
					signIn: { ...signInOf(grant), mayMakeTokens: mayMakeTokens(grant.scopes) },
				});
			} catch (error) {
				await list.drop([id]);
				throw error;
			}
			return id;
		},
		serveCapture: async (grant, account, { name, domain }) => {
			const deployment = account.deployments.find((one) => one.name === name);
			if (!deployment) throw new CloudflareError(`${account.name} has no deployment named ${name}`);
			// The deployment must take a visitor's capture passed on as theirs, which releases since
			// 2026-11-05 do: one running another release than the site's is updated first.
			if (deployment.release !== account.release)
				throw new CaptureRefused("capture-release", `${name} runs another release than the site's`);
			const store = releaseAt(await newest(), fetcher);
			const api = rest(grant.token, account.id, fetcher);
			const { host, path } = await serveCapture(
				{ api, zones: api.zone, store, release: await store.release(), fetch: fetcher },
				name,
				domain,
			);
			return { host, path };
		},
		install: async (grant, account, { name, location, by }) => {
			const id = randomToken();
			const release = await newest();
			const list = await claim(account.id, { id, by, name });
			try {
				const kept = await preflight(
					rest(grant.token, account.id, fetcher),
					name,
					await releaseAt(release, fetcher).release(),
				);
				await installs(id).start({
					id,
					accountId: account.id,
					name,
					location,
					release,
					by,
					kept,
					signIn: { ...signInOf(grant), mayMakeTokens: mayMakeTokens(grant.scopes) },
				});
			} catch (error) {
				await list.drop([id]);
				throw error;
			}
			return id;
		},
		unfinished: async (by, accountId) => {
			// Where installing isn't set up, nothing was installed from here.
			if (!options.installer) return [];
			const list = listOf(accountId);
			const found = await Promise.all(
				(await list.entries())
					.filter((entry) => entry.by === by)
					.map(async (entry) => ({
						entry,
						install: await installs(entry.id).progress(accountId, by),
					})),
			);
			// Done, it's a deployment; gone, it was removed or forgotten, unless it is only starting.
			const ended = found.filter(({ entry, install }) =>
				install ? finished(install) : !starting(entry),
			);
			if (ended.length > 0) await list.drop(ended.map(({ entry }) => entry.id));
			return found.flatMap(({ install }) => (install && !finished(install) ? [install] : []));
		},
		remove: async (grant, accountId, installId, by) => {
			const signIn = { ...signInOf(grant), mayMakeTokens: mayMakeTokens(grant.scopes) };
			if (!(await installs(installId).remove(accountId, by, signIn)))
				throw new CloudflareError("That install isn't stopped, so there's nothing to remove");
		},
		progress: async (by, accountId, installId) => installs(installId).progress(accountId, by),
		carryOn: async (grant, accountId, installId, by) => {
			const signIn = { ...signInOf(grant), mayMakeTokens: mayMakeTokens(grant.scopes) };
			if (!(await installs(installId).carryOn(accountId, by, signIn)))
				throw new CloudflareError("There is no such install waiting to be carried on");
			return installId;
		},
		revealAdminToken: async (by, accountId, installId) =>
			installs(installId).revealAdminToken(accountId, by),
		ownerLink: async (person, accountId, installId) =>
			installs(installId).ownerLink(accountId, person.id, person.email),
	};
}

/**
 * Before anything is made: the account has a workers.dev subdomain, which
 * Workflows need; it has Workers Paid, which Basin needs, found from whether
 * Basin answers; it has room for this deployment's streams, sinks and
 * pipelines, which only one deployment an account does; and every name the
 * install would give is free, so it never takes over what isn't its own.
 * A bucket and database of its names may be there only as Plovent's, data
 * kept from a deployment of this name, which the install carries on: which
 * of them were, it says.
 */
export async function preflight(
	api: ReturnType<typeof rest>,
	name: string,
	release: Pick<Release, "tables" | "migrations" | "edge">,
): Promise<{ bucket: boolean; database: boolean }> {
	if (!(await api.find("/workers/subdomain")))
		throw new InstallRefused(
			"subdomain",
			"This account has no workers.dev subdomain yet: choose one in the dashboard (Workers & Pages), then install",
		);
	const parts = partsOf(name);
	const taken = new Set<Taken>();
	for (const kind of ["streams", "sinks", "pipelines"] as const) {
		let held: { name: string }[];
		try {
			held = await api.get<{ name: string }[]>(`/pipelines/v1/${kind}?per_page=100`);
		} catch (error) {
			if (error instanceof ApiError && /paid|subscri|entitle|plan/iu.test(error.message))
				throw new NeedsWorkersPaid();
			throw error;
		}
		if (held.length + release.tables.length > PIPELINES_LIMIT)
			throw new InstallRefused(
				"room",
				"This account has no room for another deployment's tables. One deployment serves several sites: add this one as a project of the deployment you have.",
			);
		const ours = new Set(
			release.tables.map((table) => {
				const named = tablePartsOf(name, table);
				return kind === "streams" ? named.stream : kind === "sinks" ? named.sink : named.pipeline;
			}),
		);
		if (held.some((one) => ours.has(one.name))) taken.add("pipelines");
	}
	// Its capture Worker's too, made only where capture is served from a domain (installer/capture.ts).
	for (const script of [parts.worker, parts.auth, parts.capture])
		if (await api.find(`/workers/scripts/${script}/settings`)) taken.add("worker");
	for (const queue of [
		...((release.edge.metadata.bindings as { name?: string }[] | undefined)?.some(
			(binding) => binding.name === "EVALUATIONS_QUEUE",
		)
			? [parts.evaluationsQueue]
			: []),
		parts.ingestQueue,
		parts.urgentQueue,
		parts.ingestDeadLetters,
		parts.queue,
		parts.destinationsDeadLetters,
	]) {
		const queues = await api.get<{ queue_name: string }[]>(
			`/queues?name=${encodeURIComponent(queue)}`,
		);
		if (queues.some((one) => one.queue_name === queue)) taken.add("queue");
	}
	const applications = await api.get<{ name: string }[]>("/containers/applications");
	if (applications.some((one) => one.name === parts.application)) taken.add("container");
	const workflowNames = new Set(
		(
			(release.edge.metadata.bindings ?? []) as { type?: string; workflow_name?: unknown }[]
		).flatMap((binding) =>
			binding.type === "workflow" && typeof binding.workflow_name === "string"
				? [binding.workflow_name.replaceAll("{{name}}", name)]
				: [],
		),
	);
	const workflows = await api.get<{ name: string }[]>("/workflows?per_page=100");
	if (workflows.some((one) => workflowNames.has(one.name))) taken.add("workflow");

	// Kept data: tagged as this deployment's, or, untagged, a bucket whose catalog is on and a
	// database with auth's first migration. Tagged as another's, it's theirs.
	const deploymentOf = async (piece: Tagged) => {
		try {
			return (await tagsOf(api, piece))[TAG.deployment];
		} catch (error) {
			if (untaggable(error)) return undefined;
			throw error;
		}
	};
	let bucket = false;
	let there: unknown;
	try {
		there = await api.find(`/r2/buckets/${parts.bucket}`);
	} catch (error) {
		// R2's "not entitled": the account hasn't turned R2 on, which only its dashboard does.
		if (error instanceof ApiError && error.codes.includes(R2_OFF))
			throw new InstallRefused(
				"r2",
				"R2 isn't turned on in this account: turn it on in the dashboard (R2), then install",
			);
		throw error;
	}
	if (there) {
		const owner = await deploymentOf(bucketTagged(parts.bucket));
		const catalog = await api.find<{ status?: string }>(`/basin-catalog/${parts.bucket}`);
		if ((owner === undefined || owner === name) && catalog?.status === "active") bucket = true;
		else taken.add("bucket");
	}
	let database = false;
	const found = (
		await api.get<{ uuid: string; name: string }[]>(
			`/d1/database?name=${encodeURIComponent(parts.database)}`,
		)
	).find((one) => one.name === parts.database);
	if (found) {
		const first = release.migrations[0]?.name;
		let applied: string[] = [];
		try {
			const [result] = await api.post<{ results?: { name?: string }[] }[]>(
				`/d1/database/${found.uuid}/query`,
				{ sql: 'SELECT name FROM "d1_migrations"' },
			);
			applied = (result?.results ?? []).flatMap((row) => (row.name ? [row.name] : []));
		} catch (error) {
			// No d1_migrations table: not auth's.
			if (!(error instanceof ApiError) || error.passing) throw error;
		}
		const owner = await deploymentOf(databaseTagged(found.uuid));
		if (owner === name || (owner === undefined && first && applied.includes(first)))
			database = true;
		else taken.add("database");
	}
	if (taken.size > 0)
		throw new InstallRefused(
			"taken",
			`This account already has a ${[...taken].join(", ")} of the names ${name} would give its own`,
			[...taken],
		);
	return { bucket, database };
}

/** Cloudflare's code where an account hasn't R2 (engine.ts says the same once an install runs). */
const R2_OFF = 10042;

/** Roles that may create Workers and buckets: the administrators, and Workers' own admin. */
const DEPLOYING_ROLE = /administrator|workers platform admin|workers admin/iu;
