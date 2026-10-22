/**
 * Where the deployment's Durable Objects are kept (API.md §5.46): its
 * `JURISDICTION`, `eu`, `us` or `fedramp`, which Cloudflare guarantees an
 * object never leaves. Unset, Cloudflare places each object near where it was
 * first asked for.
 *
 * Every Durable Object binding is scoped to it before anything reads the env:
 * the Worker's own handlers, and each object, Workflow and entrypoint it
 * exports, through `placed`. An object is found by its name, and a name means
 * a different object in each jurisdiction, so one binding left unscoped would
 * make a second, empty object for the same person, project or job.
 *
 * Set it before the first deploy and never change it: a deployment that
 * changes it, or sets it later, starts with every object empty — people,
 * flags, tokens, saved things — and the old ones stay where they were.
 *
 * Local workerd has no jurisdictions: `jurisdiction()` throws "not
 * implemented", so under `wrangler dev` every request fails while it is set.
 * Set `JURISDICTION=` in `.dev.vars` to run one locally, unplaced.
 */

/** The jurisdictions Cloudflare keeps Durable Objects in. */
export const JURISDICTIONS = ["eu", "us", "fedramp"] as const;

export type Jurisdiction = (typeof JURISDICTIONS)[number];

/** What `JURISDICTION` may be set to in `vars`. */
export interface JurisdictionVar {
	JURISDICTION?: string;
}

/** A `JURISDICTION` that is none of Cloudflare's: thrown on the first request, as a mistake in `PRODUCTS` is. */
export class JurisdictionError extends Error {
	override name = "JurisdictionError";
}

/** The deployment's jurisdiction, null where unset or empty. Anything else is refused. */
export function jurisdictionOf(value: string | undefined): Jurisdiction | null {
	const given = value?.trim().toLowerCase() ?? "";
	if (given === "") return null;
	if ((JURISDICTIONS as readonly string[]).includes(given)) return given as Jurisdiction;
	throw new JurisdictionError(
		`JURISDICTION ${JSON.stringify(value)}: one of ${JURISDICTIONS.join(", ")}, or unset`,
	);
}

/** What of a Durable Object namespace is read here: plain, so that scripts/configure.ts can import this file. */
interface Namespace {
	jurisdiction(jurisdiction: Jurisdiction): unknown;
	idFromName(name: string): unknown;
}

/** A binding that is a Durable Object namespace: what has a jurisdiction to be scoped to. */
function isNamespace(value: unknown): value is Namespace {
	return (
		typeof value === "object" &&
		value !== null &&
		typeof (value as Namespace).jurisdiction === "function" &&
		typeof (value as Namespace).idFromName === "function"
	);
}

const scoped = new WeakMap<object, object>();

/**
 * The env with each Durable Object binding scoped to the deployment's
 * jurisdiction; the env itself where none is set. The same object for the
 * same env, and asked again with what it gave, the same: nothing is scoped
 * twice.
 */
export function placedEnv<E extends JurisdictionVar>(env: E): E {
	const kept = scoped.get(env);
	if (kept) return kept as E;
	const jurisdiction = jurisdictionOf(env.JURISDICTION);
	const placed =
		jurisdiction === null
			? env
			: (Object.fromEntries(
					Object.entries(env).map(([key, value]) => [
						key,
						isNamespace(value) ? value.jurisdiction(jurisdiction) : value,
					]),
				) as E);
	scoped.set(env, placed);
	scoped.set(placed, placed);
	return placed;
}

/** A class to place: TypeScript takes a mixin's base only as `any[]` arguments. */
// oxlint-disable-next-line typescript/no-explicit-any -- a mixin's base must take any[] (TS2545)
type Constructor = abstract new (...args: any[]) => object;

/**
 * An object, Workflow or entrypoint class whose `env` is placed: each is
 * constructed `(ctx, env)`, and reaches other objects through its own env,
 * not the Worker's.
 */
export function placed<T extends Constructor>(Base: T): T {
	abstract class Placed extends Base {
		// oxlint-disable-next-line typescript/no-explicit-any -- a mixin's constructor must take any[] (TS2545)
		constructor(...args: any[]) {
			super(args[0], placedEnv(args[1] as JurisdictionVar), ...args.slice(2));
		}
	}
	return Placed;
}
