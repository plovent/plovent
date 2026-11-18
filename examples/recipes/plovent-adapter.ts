// plovent-adapter.ts: a Plovent adapter for Vercel's Flags SDK (`flags` 4), copied into your app beside
// plovent.server.ts. A flag's `decide` reads the visitor from the identity cookie the browser client keeps
// and asks Plovent's `/flags` for them once a request, however many flags the page declares.
// Guide: /docs/guides/vercel-flags.

import type { Adapter } from "flags";
import {
	type FlagRecord,
	type FlagsBootstrap,
	type FlagsResponse,
	variantOfRecord,
} from "./plovent";
import {
	flagsFor,
	type HeadersLike,
	type PloventConfig,
	type VisitorPlace,
	vercelVisitor,
	visitorOf,
} from "./plovent.server";

/** Who a flag is decided for: the visitor the identity cookie names. */
export interface PloventEntities {
	distinctId: string;
	isIdentified: boolean;
	cookielessCarry?: string | undefined;
}

/**
 * Plovent's adapters: `variant()` gives an experiment's variant key (else the flag's string or
 * boolean value), `value()` the flag's value whole, an object's too. A visitor the request names
 * none of (a first visit, Global Privacy Control, a bot), and a flag `/flags` did not decide in time,
 * get the flag's `defaultValue`: make it the experiment's control.
 */
export function createPloventAdapter(
	config: PloventConfig,
	// The visitor's address and place, which the deployment takes on a proxy secret's word: Vercel's
	// headers unless said.
	visitorWhere: (headers: HeadersLike) => { ip?: string; place?: VisitorPlace } = vercelVisitor,
) {
	/** The entities for a request's headers, where the visitor is, and `/flags`' answer for them: one ask a request. */
	const identified = new WeakMap<object, PloventEntities | undefined>();
	const where = new WeakMap<PloventEntities, { ip?: string; place?: VisitorPlace }>();
	const answers = new WeakMap<PloventEntities, Promise<FlagsResponse | undefined>>();

	const identify = ({ headers }: { headers: HeadersLike }): PloventEntities | undefined => {
		if (identified.has(headers)) return identified.get(headers);
		const read = new Headers();
		for (const name of ["cookie", "user-agent", "sec-gpc"]) {
			const value = headers.get(name);
			if (value !== null) read.set(name, value);
		}
		const visitor = visitorOf(read, config);
		const entities = visitor
			? {
					distinctId: visitor.distinctId,
					isIdentified: visitor.isIdentified,
					cookielessCarry: visitor.cookielessCarry,
				}
			: undefined;
		identified.set(headers, entities);
		if (entities) where.set(entities, visitorWhere(headers));
		return entities;
	};

	const answerFor = (entities: PloventEntities) => {
		let answer = answers.get(entities);
		if (!answer) {
			answer = flagsFor({ ...entities, isNew: false }, where.get(entities) ?? {}, config);
			answers.set(entities, answer);
		}
		return answer;
	};

	// The app's page for the flag, which the Flags Explorer links to.
	const origin = (key: string) => `${config.host.replace(/\/+$/u, "")}/flags/${key}`;

	const adapter = <T>(
		id: symbol,
		read: (record: FlagRecord) => unknown,
	): Adapter<T, PloventEntities> => ({
		adapterId: id,
		origin,
		identify,
		decide: async ({ key, entities, defaultValue }) => {
			const record = entities ? (await answerFor(entities))?.flags[key] : undefined;
			return ((record ? read(record) : undefined) ?? defaultValue) as T;
		},
		// `evaluate()` asks for a page's flags together: still one `/flags` answer.
		bulkDecide: async ({ flags, entities }) => {
			const answer = entities ? await answerFor(entities) : undefined;
			const out: Record<string, T> = {};
			for (const { key, defaultValue } of flags) {
				const record = answer?.flags[key];
				out[key] = ((record ? read(record) : undefined) ?? defaultValue) as T;
			}
			return out;
		},
	});

	const VARIANT = Symbol("plovent-variant");
	const VALUE = Symbol("plovent-value");
	return {
		variant: (): Adapter<string | boolean, PloventEntities> => adapter(VARIANT, variantOfRecord),
		value: <T>(): Adapter<T, PloventEntities> =>
			adapter(VALUE, (record) => record.value ?? undefined),
		identify,
		/**
		 * The same answer as the page's bootstrap, for the browser client to start from and to report
		 * what the page shows: the SDK decides on the server and reports nothing, and Plovent counts an
		 * exposure only from the visitor's own browser.
		 */
		bootstrap: async ({
			headers,
		}: {
			headers: HeadersLike;
		}): Promise<FlagsBootstrap | undefined> => {
			const entities = identify({ headers });
			const response = entities ? await answerFor(entities) : undefined;
			return entities && response
				? { distinctId: entities.distinctId, isIdentified: entities.isIdentified, response }
				: undefined;
		},
	};
}

let fromEnv: ReturnType<typeof createPloventAdapter> | undefined;

/**
 * The adapters from the environment, made on first use: `PLOVENT_HOST`, `PLOVENT_PROJECT_TOKEN`, and
 * `PLOVENT_PROXY_SECRET` where the deployment should see the visitor's address and place.
 */
export const ploventAdapter = {
	variant: () => env().variant(),
	value: <T>() => env().value<T>(),
};

function env() {
	if (fromEnv) return fromEnv;
	const { PLOVENT_HOST, PLOVENT_PROJECT_TOKEN, PLOVENT_PROXY_SECRET } = process.env;
	if (!PLOVENT_HOST || !PLOVENT_PROJECT_TOKEN)
		throw new Error("Plovent's Flags SDK adapter: set PLOVENT_HOST and PLOVENT_PROJECT_TOKEN");
	fromEnv = createPloventAdapter({
		host: PLOVENT_HOST,
		projectToken: PLOVENT_PROJECT_TOKEN,
		proxySecret: PLOVENT_PROXY_SECRET,
	});
	return fromEnv;
}
