/**
 * `cloudflare:workers`, for the few Worker modules the core project's Node
 * tests import only for their types or for code that never touches a Durable
 * Object or a Workflow — the API's router, which imports the tokens' object
 * and the batch exports' Workflow. A test that needs a real object runs in
 * workerd, in its package's own project.
 */

export class DurableObject<Env = unknown> {
	protected ctx: unknown;
	protected env: Env;
	constructor(ctx: unknown, env: Env) {
		this.ctx = ctx;
		this.env = env;
	}
}

export class WorkflowEntrypoint<Env = unknown, Params = unknown> {
	protected ctx: unknown;
	protected env: Env;
	constructor(ctx: unknown, env: Env) {
		this.ctx = ctx;
		this.env = env;
	}
	declare run: (event: Params, step: unknown) => Promise<unknown>;
}

export const env: Record<string, unknown> = {};
