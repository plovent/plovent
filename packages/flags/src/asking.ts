/**
 * How a question asked for the flags object's Workflows fares: whether
 * another try may answer it, and the error as a point or a check keeps it;
 * and how a point or a guardrail check is held to the project's UTC day,
 * `EXPERIMENT_DAILY_BYTES` (API.md §5.39, §5.45): admitted by its dry price,
 * or, unpriced, only while the day has room, and then charged what Basin
 * reports its asking read, in place of what it was admitted at — so the
 * day's budget holds whatever the estimate said, or where there was none.
 */

import type { WorkflowStepConfig } from "cloudflare:workers";
import type { Json } from "./experiments.ts";
import type { FlagStore } from "./store.ts";

/** Whether a failed question may answer on another try: throttled, or the server's fault. */
export function mayAnswerLater(error: unknown): boolean {
	const status = (error as { status?: unknown } | null)?.status;
	return typeof status !== "number" || status === 429 || status >= 500;
}

/** An error as a point keeps it: the API's code and detail, or what was thrown. */
export function pointError(error: unknown): { code: string; detail: string } {
	const body = (error as { body?: { code?: unknown; detail?: unknown } } | null)?.body;
	if (body && typeof body.code === "string" && typeof body.detail === "string") {
		return { code: body.code, detail: body.detail };
	}
	return { code: "failed", detail: error instanceof Error ? error.message : String(error) };
}

/** The project's questions, as a point asks and prices them: `PointsKit`'s. */
interface Questions {
	/** A question asked as `/v0/query` asks it; `read` told what each of its reads scanned. */
	ask(question: Json, read?: (bytes: number) => void): Promise<unknown>;
	/** A question's price, dry, in bytes; null where it cannot be priced. */
	price(question: Json): Promise<number | null>;
	/** `EXPERIMENT_DAILY_BYTES`. */
	dailyBytes: number;
}

/** What `step.do` is: a Workflow's, or a test's. */
interface Steps {
	do<T>(name: string, config: WorkflowStepConfig, run: () => Promise<T>): Promise<T>;
}

/** A settle's step: one quick call to the flags object. */
const SETTLE: WorkflowStepConfig = {
	retries: { limit: 2, delay: "1 second", backoff: "exponential" },
	timeout: "30 seconds",
};

/** What admitting a point came to: its day's admission, the bytes it was admitted at, and the day. */
export type Admitted = ({ admitted: true } | { admitted: false; detail: string }) & {
	bytes: number;
	/** The UTC day it was admitted on; null for a backfill's, which its token's hour paid for. */
	day: string | null;
};

/**
 * A question admitted against the project's UTC day: by its dry price, or,
 * where it has none, while the day has room. A backfill's every day was
 * priced and charged to its token when asked.
 */
export async function admitPoint(
	store: Pick<FlagStore, "experiments">,
	kit: Pick<Questions, "price" | "dailyBytes">,
	question: Json,
	backfill: boolean,
	now: () => number,
): Promise<Admitted> {
	if (backfill) return { admitted: true, bytes: 0, day: null };
	const priced = await kit.price(question);
	const at = now();
	const answer = await store.experiments({
		op: "point_admit",
		bytes: priced ?? 0,
		limit: kit.dailyBytes,
		now: at,
		...(priced === null ? { unpriced: true } : {}),
	});
	return { ...answer, bytes: priced ?? 0, day: new Date(at).toISOString().slice(0, 10) };
}

/** What asking came to: the answer, or why it was refused; and what Basin says it read. */
export type Asked = ({ answer: Json } | { refused: { code: string; detail: string } }) & {
	read: number;
};

/** A question asked, what it read counted: thrown where another try may answer. */
export async function askPoint(kit: Pick<Questions, "ask">, question: Json): Promise<Asked> {
	let read = 0;
	const tally = (bytes: number) => {
		read += bytes;
	};
	try {
		return { answer: (await kit.ask(question, tally)) as Json, read };
	} catch (thrown) {
		// Another try may answer a throttled or failed engine; nothing will answer a refusal.
		if (mayAnswerLater(thrown)) throw thrown;
		return { refused: pointError(thrown), read };
	}
}

/**
 * The day charged what the asking read, as Basin reported it, in place of
 * what it was admitted at: a step of its own, once whatever the tries.
 * Nothing for a backfill's, which its token's hour paid for, nor where an
 * instance begun before days were kept replays its admission.
 */
export async function settlePoint(
	steps: Steps,
	store: Pick<FlagStore, "experiments">,
	name: string,
	admitted: Admitted,
	read: number,
): Promise<void> {
	const day = admitted.day;
	if (typeof day !== "string" || read === admitted.bytes) return;
	await steps.do(name, SETTLE, () =>
		store.experiments({ op: "point_settle", day, bytes: read - admitted.bytes }),
	);
}
