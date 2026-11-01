/**
 * Writes the ingest lab's Worker config (research/ingest-lab.md):
 * apps/edge-self/wrangler.lab.jsonc, from the test deployment's
 * wrangler.jsonc and what the lab's install made, read live from the
 * account, so the lab's own code deploys over its install with every
 * binding it was given, and the lab's arms' too.
 *
 *   set -a; . ./.env; set +a
 *   node --experimental-strip-types scripts/lab-config.ts [--name plovent-lab] \
 *     [--k2-stream <id>] [--k2-endpoint <url>] [--k2-subscription <id>]
 *
 * Then `wrangler deploy -c apps/edge-self/wrangler.lab.jsonc` (a new class is
 * a lifecycle change, so a deploy, not a version). Prints no secret: the
 * Worker's secrets stay on it across deploys and are never read.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";

const { values } = parseArgs({
	options: {
		name: { type: "string", default: "plovent-lab" },
		"k2-stream": { type: "string" },
		"k2-endpoint": { type: "string" },
		"k2-subscription": { type: "string" },
	},
});
const NAME = values.name as string;
const ACCOUNT = process.env.CLOUDFLARE_ACCOUNT_ID;
const TOKEN = process.env.CLOUDFLARE_API_TOKEN;
if (!ACCOUNT || !TOKEN)
	throw new Error("CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN: from .env");

interface Binding {
	name: string;
	type: string;
	pipeline?: string;
	bucket_name?: string;
	queue_name?: string;
	service?: string;
	namespace_id?: string;
	text?: string;
	json?: unknown;
}

async function api<T>(path: string): Promise<T> {
	const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}${path}`, {
		headers: { authorization: `Bearer ${TOKEN}` },
	});
	const body = (await response.json()) as { success: boolean; result: T; errors: unknown };
	if (!body.success) throw new Error(`${path}: ${JSON.stringify(body.errors)}`);
	return body.result;
}

const live = await api<{ bindings: Binding[] }>(`/workers/scripts/${NAME}/settings`);
const byName = new Map(live.bindings.map((binding) => [binding.name, binding]));
const workflows =
	await api<Array<{ name: string; class_name: string; script_name: string }>>(
		"/workflows?per_page=100",
	);

/** JSONC as wrangler reads it: comments and trailing commas outside strings dropped. */
function parseJsonc(text: string): unknown {
	let out = "";
	for (let i = 0; i < text.length; i++) {
		const c = text[i] as string;
		if (c === '"') {
			let j = i + 1;
			while (j < text.length && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
			out += text.slice(i, j + 1);
			i = j;
		} else if (c === "/" && text[i + 1] === "/") {
			while (i < text.length && text[i] !== "\n") i++;
			out += "\n";
		} else if (c === "/" && text[i + 1] === "*") {
			i = text.indexOf("*/", i + 2) + 1;
		} else out += c;
	}
	return JSON.parse(out.replace(/,(\s*[}\]])/g, "$1"));
}

// oxlint-disable-next-line typescript/no-explicit-any -- wrangler's config, as a template
type Config = Record<string, any>;
const template = parseJsonc(readFileSync("apps/edge-self/wrangler.jsonc", "utf8")) as Config;
const config: Config = structuredClone(template);
config.name = NAME;

// Vars: the install's own, then the lab's.
const vars: Record<string, unknown> = {};
for (const binding of live.bindings) {
	if (binding.type === "plain_text") vars[binding.name] = binding.text;
	if (binding.type === "json") vars[binding.name] = binding.json;
}
Object.assign(vars, {
	LAB_ARMS: "1",
	SERVER_TIMING: "1",
	// The load generator is one client at many times a real one's rate.
	INGEST_RATE_LIMIT: false,
	INGEST_CLIENT_RATE_LIMIT: false,
	// Nor a day's quota: its million a day stopped the first suite at 18:40 (research/ingest-lab.md).
	DAILY_EVENT_QUOTA: false,
	...(values["k2-endpoint"] ? { LAB_K2_ENDPOINT: values["k2-endpoint"] } : {}),
	...(values["k2-subscription"] ? { LAB_K2_SUBSCRIPTION: values["k2-subscription"] } : {}),
});
config.vars = vars;

// The lab's arms' objects, beside the deployment's.
config.durable_objects.bindings = [
	...config.durable_objects.bindings,
	{ name: "LAB_BUFFER", class_name: "LabBufferDO" },
	{ name: "LAB_K2_CONSUMERS", class_name: "LabK2ConsumerDO" },
];
config.exports = {
	...config.exports,
	LabBufferDO: { type: "durable-object", storage: "sqlite" },
	LabK2ConsumerDO: { type: "durable-object", storage: "sqlite" },
};

// Each stream as the install made it.
config.pipelines = config.pipelines.map((one: { binding: string }) => {
	const made = byName.get(one.binding)?.pipeline;
	if (!made) throw new Error(`the install has no stream for ${one.binding}`);
	return { binding: one.binding, stream: made };
});

for (const bucket of config.r2_buckets ?? []) {
	const made = byName.get(bucket.binding)?.bucket_name;
	if (made) bucket.bucket_name = made;
}

// Each queue as the install named it: those it binds by their bindings, and the
// rest, the ingest queue's dead letters, which nothing binds, by its name. The
// lab's arms spill to INGEST_QUEUE, as capture does, consumed as the template says.
const ofLab = (queue: string) =>
	queue.startsWith(`${template.name}-`) ? `${NAME}${queue.slice(template.name.length)}` : queue;
const queueNames = new Map<string, string>(
	template.queues.producers.map((one: { binding: string; queue: string }) => [
		one.queue,
		byName.get(one.binding)?.queue_name ?? ofLab(one.queue),
	]),
);
const queueOf = (queue: string) => queueNames.get(queue) ?? ofLab(queue);
config.queues = {
	producers: template.queues.producers.map((one: { queue: string }) => ({
		...one,
		queue: queueOf(one.queue),
	})),
	consumers: template.queues.consumers.map(
		(one: { queue: string; dead_letter_queue?: string }) => ({
			...one,
			queue: queueOf(one.queue),
			...(one.dead_letter_queue ? { dead_letter_queue: queueOf(one.dead_letter_queue) } : {}),
		}),
	),
};

config.workflows = config.workflows.map((one: { class_name: string }) => {
	const made = workflows.find((w) => w.script_name === NAME && w.class_name === one.class_name);
	if (!made) throw new Error(`the install has no workflow for ${one.class_name}`);
	return { ...one, name: made.name };
});

config.services = [{ binding: "AUTH", service: byName.get("AUTH")?.service ?? `${NAME}-auth` }];
config.ratelimits = (config.ratelimits ?? []).map(
	(one: { name: string; namespace_id: string }) => ({
		...one,
		namespace_id: byName.get(one.name)?.namespace_id ?? one.namespace_id,
	}),
);
// The lab sends no mail.
delete config.send_email;
if (values["k2-stream"]) config.k2 = [{ binding: "LAB_K2", stream: values["k2-stream"] }];

writeFileSync(
	"apps/edge-self/wrangler.lab.jsonc",
	`// Written by scripts/lab-config.ts for ${NAME}: the ingest lab (research/ingest-lab.md).\n// Never deploy it over a real deployment.\n${JSON.stringify(config, null, 2)}\n`,
);
console.log(`wrote apps/edge-self/wrangler.lab.jsonc for ${NAME}`);
