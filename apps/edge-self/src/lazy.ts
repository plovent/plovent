/**
 * Durable Object and Workflow classes whose code is loaded when one is first
 * used, rather than when the Worker starts (scripts/build.mjs): the class
 * the Worker exports is a thin one, and the one that does the work is in a
 * module it imports by `import()`.
 *
 * An object's thin class loads its real one inside `blockConcurrencyWhile` in
 * its constructor, so nothing reaches it before it is there, and hands each
 * call on: `fetch`, `alarm`, `webSocket*` and its RPC methods alike, each a
 * method of its prototype, as Workers RPC needs them. The methods are named
 * where the class is made, and the type checker holds the names to the real
 * class's public methods, every one.
 */

import {
	DurableObject,
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";

/** The public methods of a class's instances: what a stub or the runtime may call. */
export type Methods<T> = {
	[K in keyof T]: [T[K]] extends [never]
		? never
		: T[K] extends (...args: never[]) => unknown
			? K
			: never;
}[keyof T] &
	string;

/** Each thin object's real one, once loaded. */
const loaded = new WeakMap<object, Record<string, (...args: unknown[]) => unknown>>();

/**
 * A Durable Object class that loads its real class, `load()`'s, as it is
 * constructed, and hands it every call to one of `methods`, which must name
 * each of the real class's public methods.
 */
export function lazyObject<Impl extends object, const M extends Methods<Impl>>(
	load: () => Promise<new (ctx: DurableObjectState, env: never) => Impl>,
	methods: readonly M[],
	..._every: [Exclude<Methods<Impl>, M>] extends [never]
		? []
		: [missing: `name every method: ${Exclude<Methods<Impl>, M>}`]
): new (ctx: DurableObjectState, env: never) => DurableObject<unknown> {
	class Lazy extends DurableObject<unknown> {
		constructor(ctx: DurableObjectState, env: unknown) {
			super(ctx, env);
			void ctx.blockConcurrencyWhile(async () => {
				const Real = await load();
				loaded.set(this, new Real(ctx, env as never) as never);
			});
		}
	}
	for (const name of methods) {
		Object.defineProperty(Lazy.prototype, name, {
			configurable: true,
			writable: true,
			value: function (this: object, ...args: unknown[]) {
				const real = loaded.get(this);
				const method = real?.[name];
				if (!method) throw new Error(`${name} was called before the object's class was loaded`);
				return method.apply(real, args);
			},
		});
	}
	return Lazy;
}

/** A Workflow class whose `run` loads its real class, `load()`'s, and runs that. */
export function lazyWorkflow<Env, Params>(
	load: () => Promise<
		new (
			ctx: ExecutionContext,
			env: Env,
		) => { run(event: Readonly<WorkflowEvent<Params>>, step: WorkflowStep): Promise<unknown> }
	>,
): typeof WorkflowEntrypoint<Env, Params> {
	return class LazyWorkflow extends WorkflowEntrypoint<Env, Params> {
		override async run(event: Readonly<WorkflowEvent<Params>>, step: WorkflowStep) {
			const Real = await load();
			return new Real(this.ctx, this.env).run(event, step);
		}
	};
}
