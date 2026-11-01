import type { CapturedBatch, EdgeOptions } from "@plovent/edge";
import type { IngestDeps } from "@plovent/ingest";
import { describe, expect, it, vi } from "vitest";
import { type CaptureMessage, captured as fromStored } from "./ingest-queue.ts";
import { backgroundArm } from "./lab-queue.ts";

const TOKEN = "phc_lab";

/** Deps whose sink stores the first `delivered` events of each send, or all, and records them. */
function options(sink: { delivered?: number; throws?: boolean } = {}): {
	options: EdgeOptions;
	stored: string[];
} {
	const stored: string[] = [];
	const deps: IngestDeps = {
		tenants: {
			byToken: async (token) => {
				if (sink.throws) throw new Error("tenants down");
				return token === TOKEN ? { project_id: "p", enabled: true, quota: null } : null;
			},
		},
		people: {
			touches: 0,
			process: async (_project, distinctId, steps) => ({
				results: steps.map(() => ({ person_id: `p_${distinctId}`, properties: {}, created_at: 0 })),
				cached: false,
			}),
			lookup: async () => null,
		},
		sink: {
			emit: async (events) => {
				const delivered = sink.delivered ?? events.length;
				stored.push(...events.slice(0, delivered).map((event) => event.event_id));
				if (delivered < events.length) {
					throw Object.assign(new Error("stream down"), { delivered });
				}
				return { too_big: new Set<string>() };
			},
		},
		meter: { record: () => {} },
		clock: { now: () => Date.now() },
	};
	return { options: { deps }, stored };
}

const uuid = (i: number) => `0199a1b2-0000-7000-8000-${String(i).padStart(12, "0")}`;

function captured(events: number): CapturedBatch {
	return {
		payload: {
			token: TOKEN,
			sent_at: null,
			bytes: 0,
			events: Array.from({ length: events }, (_, i) => ({
				event: "$pageview",
				uuid: uuid(i),
				distinct_id: "visitor",
				properties: {},
			})),
		},
		origin: "https://site.test",
		client: { ip: "192.0.2.1", userAgent: "test" },
		geo: null,
		received: Date.now(),
	};
}

/** The ingest queue, recording the batches it is sent. */
function fakeQueue() {
	const sent: CapturedBatch[] = [];
	const queue = {
		send: async (body: CaptureMessage) => {
			if ("spilled" in body) throw new Error("not spilled here");
			const { kind: _kind, ...batch } = body;
			sent.push(fromStored(batch));
		},
	} as unknown as Queue<CaptureMessage>;
	return { queue, sent };
}

describe("arm h: answered at once, ingested after", () => {
	async function run(sink: { delivered?: number; throws?: boolean }) {
		const { queue, sent } = fakeQueue();
		const pending: Promise<unknown>[] = [];
		const ingest = options(sink);
		const arm = backgroundArm(
			[queue],
			(promise) => void pending.push(promise),
			() => ingest.options,
		);
		if (!("handoff" in arm)) throw new Error("not a handoff arm");
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		await arm.handoff(captured(3));
		// Answered before anything was stored.
		const storedAtAnswer = ingest.stored.length;
		await Promise.all(pending);
		const spills = log.mock.calls.map((call) => String(call[0]));
		log.mockRestore();
		error.mockRestore();
		return { sent, stored: ingest.stored, storedAtAnswer, spills };
	}

	it("answers before the sink, then stores the batch", async () => {
		const { sent, stored, storedAtAnswer, spills } = await run({});
		expect(storedAtAnswer).toBe(0);
		expect(stored).toHaveLength(3);
		expect(sent).toEqual([]);
		expect(spills).toEqual([]);
	});

	it("spills what the sink left unsent to the ingest queue, and only that", async () => {
		const { sent, spills } = await run({ delivered: 1 });
		expect(sent).toHaveLength(1);
		expect(sent[0]?.payload.events.map((event) => event.uuid)).toEqual([uuid(1), uuid(2)]);
		expect(spills).toEqual(["lab-spill arm=h reason=unsent events=2"]);
	});

	it("spills the whole batch where ingest threw", async () => {
		const { sent, spills } = await run({ throws: true });
		expect(sent[0]?.payload.events).toHaveLength(3);
		expect(spills).toEqual(["lab-spill arm=h reason=threw events=3"]);
	});
});
