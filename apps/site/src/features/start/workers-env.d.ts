/**
 * The Worker's bindings and secrets, as the Cloudflare Vite plugin serves
 * them; and the little of Durable Objects the installer uses, declared here
 * because the site compiles against the DOM's types, not Workers' whole set.
 */
declare module "cloudflare:workers" {
	export const env: Record<string, unknown>;

	export interface DurableObjectStorage {
		get<T>(key: string): Promise<T | undefined>;
		put(entries: Record<string, unknown>): Promise<void>;
		delete(keys: string[]): Promise<number>;
		deleteAll(): Promise<void>;
		setAlarm(at: number): Promise<void>;
		/** When the alarm is set for, in ms since the epoch, or null with none set. */
		getAlarm(): Promise<number | null>;
	}

	export interface DurableObjectState {
		readonly storage: DurableObjectStorage;
		blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
	}

	export abstract class DurableObject<Env = unknown> {
		protected readonly ctx: DurableObjectState;
		protected readonly env: Env;
		constructor(ctx: DurableObjectState, env: Env);
	}
}

declare module "cloudflare:durable-objects" {
	/** Marks methods safe to run twice, which the runtime's automatic retries may then run again. */
	export function retryable(...methods: ((...args: never[]) => unknown)[]): void;
}
