// Test-only entrypoint: the lab's objects in the Workers test pool, the load
// object loading a stand-in for the target, which answers at once and keeps
// what it was sent. The real entrypoint is src/worker.ts.
import type { HttpAnswer, Net } from "../src/driver.ts";
import { LoadDO as Real, RunDO } from "../src/worker.ts";
import loadgen from "../src/worker.ts";

/** What the stand-in target was sent, by `lab_run`. */
export const target = { requests: 0, byRun: new Map<string, Set<string>>() };

const standIn: Net = {
	async http(url, init): Promise<HttpAnswer> {
		target.requests++;
		const batch = (
			JSON.parse(init.body) as { batch: { uuid: string; properties: { lab_run: string } }[] }
		).batch;
		for (const event of batch) {
			const run = event.properties.lab_run;
			const seen = target.byRun.get(run) ?? new Set<string>();
			seen.add(event.uuid);
			target.byRun.set(run, seen);
		}
		const results = Object.fromEntries(batch.map((event) => [event.uuid, { result: "ok" }]));
		return {
			status: 200,
			serverTiming: "dedupe;dur=1.0, sink;dur=2.0",
			body: url.endsWith("/batch") ? "{}" : JSON.stringify({ results }),
		};
	},
	async ws() {
		throw new Error("no sockets in these tests");
	},
};

export class LoadDO extends Real {
	protected override net(): Net {
		return standIn;
	}
}

export { RunDO };
export default loadgen;
