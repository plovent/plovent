/**
 * Stripe invoices' lines, a row for each month a line's revenue is
 * recognised in: the derived table the revenue views read (API.md §5.35).
 * PostHog explodes `lines.data[]` when its `revenue_item` view is read
 * (`products/revenue_analytics/backend/views/sources/stripe/revenue_item.py`
 * at `938cae8f0d`, MIT); Basin SQL refuses `UNNEST` and `LATERAL` and makes
 * `generate_series` only as a list, so here a line is split as its invoice is
 * written, by the rules PostHog's SQL applies:
 *
 * - **Its amount** is the line's, less the sum of its `discount_amounts`, and
 *   never below 0, in the currency's minor units: read as ClickHouse's
 *   `JSONExtractUInt` and `JSONExtractInt` read them, so a negative amount
 *   (a proration's credit) counts 0.
 * - **Its months** are `round(days / 30.44)` of its period, and at least
 *   one: the days counted as `dateDiff('day', …)` counts them, between UTC
 *   calendar days.
 * - **Each month** is dated the period's start that many months on, as
 *   ClickHouse's `addMonths` moves a time: the day kept, or the month's last
 *   if it has fewer, and the time of day kept.
 * - **The invoice's** customer, subscription and coupon go with each line:
 *   the subscription as PostHog's curated `subscription_id` reads it, the
 *   field Stripe moved in 2025 when the old one is empty, and whether it is
 *   paid as its curated `paid` does, `status = 'paid'` where `paid` is gone.
 *
 * Where PostHog's SQL falls back to the invoice's `created` for a line with
 * no `period`, `JSONExtractUInt`'s 0 for a missing key means it never does,
 * and such a line is dated 1970. Here it is dated when the invoice was made,
 * as the fallback means. A product moved by Stripe's 2025 API
 * (`pricing.price_details.product`) is read where `price.product` is not.
 *
 * **The table follows its Invoice table's mode.** Where invoices are written
 * a few at a time — an append or incremental sync's batches, a webhook —
 * `replaceInvoiceLines` is called with the rows written: each invoice's
 * earlier lines are deleted and its lines now added in one Iceberg commit,
 * an equality delete on `invoice_id` beside the new file, so a reader sees
 * an invoice's old lines or its new ones, never both or neither; the commit
 * is made once per `batch`, and making it again leaves the same rows. Where
 * the Invoice table is read in full and replaced at the end, its lines are
 * staged a batch at a time and replace the lines table whole with it
 * (`stageInvoiceLines`, `replaceAllInvoiceLines`), so an invoice no longer
 * listed loses its lines too.
 */

import type { TableMetadata, WrittenFile } from "@plovent/iceberg";
import { BATCH_SUMMARY_KEY, commitOnce, type TableTarget, writeBatch, writeKeys } from "./load.ts";

/** PostHog's days in a month, which a period's length is divided by (`AVERAGE_DAYS_PER_MONTH`). */
export const AVERAGE_DAYS_PER_MONTH = 30.44;

const DAY_S = 86_400;

/**
 * The months a period is recognised over (`_calculate_months_for_period`):
 * the UTC calendar days between its ends over 30.44, rounded, and at least
 * one. Both ends are epoch seconds.
 */
export function periodMonths(startSeconds: number, endSeconds: number): number {
	const days = Math.floor(endSeconds / DAY_S) - Math.floor(startSeconds / DAY_S);
	// No period's day count is an odd multiple of 15.22, so ClickHouse's
	// banker's rounding and `Math.round` never part.
	return Math.max(Math.trunc(Math.round(days / AVERAGE_DAYS_PER_MONTH)), 1);
}

/**
 * ClickHouse's `addMonths` of a UTC time, epoch milliseconds: the same day
 * and time of day `months` on, or the last day of that month where it is
 * shorter.
 */
export function addMonthsUtc(ms: number, months: number): number {
	const at = new Date(ms);
	const month = at.getUTCMonth() + months;
	const year = at.getUTCFullYear() + Math.floor(month / 12);
	const target = ((month % 12) + 12) % 12;
	const last = new Date(Date.UTC(year, target + 1, 0)).getUTCDate();
	return Date.UTC(
		year,
		target,
		Math.min(at.getUTCDate(), last),
		at.getUTCHours(),
		at.getUTCMinutes(),
		at.getUTCSeconds(),
		at.getUTCMilliseconds(),
	);
}

/** A row of the lines table: one line of an invoice, in one month of its period. */
export type InvoiceLineRow = {
	invoice_id: string;
	invoice_item_id: string | null;
	/** Which month of the line's period, from 0. */
	month_index: number;
	period_months: number;
	/** The month's start, epoch seconds: the period's start that many months on. */
	timestamp: number;
	/** When the invoice was made, epoch seconds, as Stripe's `created`. */
	created: number | null;
	paid: boolean;
	customer_id: string | null;
	subscription_id: string | null;
	product_id: string | null;
	coupon: string | null;
	coupon_id: string | null;
	/** The line's currency, upper-cased. */
	currency: string | null;
	/** The line's whole amount, after discounts, in minor units: the month's share is the view's to take. */
	amount: number;
};

/** The lines table's columns, in order, each with its Iceberg type. */
export const INVOICE_LINE_COLUMNS: ReadonlyArray<{
	name: keyof InvoiceLineRow;
	type: "string" | "long" | "boolean";
}> = [
	{ name: "invoice_id", type: "string" },
	{ name: "invoice_item_id", type: "string" },
	{ name: "month_index", type: "long" },
	{ name: "period_months", type: "long" },
	{ name: "timestamp", type: "long" },
	{ name: "created", type: "long" },
	{ name: "paid", type: "boolean" },
	{ name: "customer_id", type: "string" },
	{ name: "subscription_id", type: "string" },
	{ name: "product_id", type: "string" },
	{ name: "coupon", type: "string" },
	{ name: "coupon_id", type: "string" },
	{ name: "currency", type: "string" },
	{ name: "amount", type: "long" },
];

/**
 * The lines table of an Invoice table: its SQL name with `__revenue_lines`,
 * and the schema's id, as `icebergTableName` in `sync.ts` makes the Invoice
 * table's own.
 */
export function revenueLinesTable(tableName: string, schemaId: string): string {
	return `${tableName}__revenue_lines_${schemaId}`.toLowerCase().replaceAll("-", "_");
}

/** A JSON value, from a column written as its text or handed over as it was read. */
function json(value: unknown): unknown {
	if (typeof value !== "string") return value;
	try {
		return JSON.parse(value) as unknown;
	} catch {
		return null;
	}
}

function record(value: unknown): Record<string, unknown> | null {
	return value !== null && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

/** The value at a path of keys, as `JSONExtract…` walks one. */
function at(value: unknown, ...path: string[]): unknown {
	let here: unknown = json(value);
	for (const key of path) {
		const object = record(here);
		if (!object) return undefined;
		here = object[key];
	}
	return here;
}

/** `JSONExtractString`'s text, null where it would be empty: an id, or an expanded object's. */
function text(value: unknown): string | null {
	if (typeof value === "string") return value === "" ? null : value;
	const id = record(value)?.id;
	return typeof id === "string" && id !== "" ? id : null;
}

/** A number as ClickHouse reads one from JSON: a number, or a string that is one. */
function numeric(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && /^\s*[+-]?\d+(\.\d+)?\s*$/.test(value)) return Number(value);
	return null;
}

/** `JSONExtractUInt`: a number that fits, else 0; so a negative one is 0. */
function unsigned(value: unknown): number {
	const n = numeric(value);
	return n === null || n < 0 ? 0 : Math.trunc(n);
}

/** `JSONExtractInt`: a number, else 0. */
function signed(value: unknown): number {
	const n = numeric(value);
	return n === null ? 0 : Math.trunc(n);
}

/** Epoch seconds, as a synced table keeps `created`: a number, or its text. */
function seconds(value: unknown): number | null {
	const n = numeric(value);
	return n === null ? null : Math.trunc(n);
}

/** PostHog's curated `paid`: the column where it is there, `status = 'paid'` where Stripe's 2025 API dropped it. */
function paidOf(invoice: Record<string, unknown>): boolean {
	const paid = invoice.paid;
	if (typeof paid === "boolean") return paid;
	if (typeof paid === "number") return paid !== 0;
	return invoice.status === "paid";
}

/**
 * PostHog's curated `subscription_id`: the column where it holds one, else
 * where Stripe's 2025 API moved it (`parent.subscription_details`).
 */
function subscriptionOf(invoice: Record<string, unknown>): string | null {
	return (
		text(invoice.subscription) ?? text(at(invoice.parent, "subscription_details", "subscription"))
	);
}

/**
 * An invoice's lines, each split over the months of its period. An invoice
 * with no id has none; nor does one with no `lines.data`.
 */
export function invoiceLines(invoice: Record<string, unknown>): InvoiceLineRow[] {
	const id = text(invoice.id);
	if (id === null) return [];
	const data = at(invoice.lines, "data");
	if (!Array.isArray(data)) return [];
	const created = seconds(invoice.created);
	const shared = {
		invoice_id: id,
		created,
		paid: paidOf(invoice),
		customer_id: text(invoice.customer),
		subscription_id: subscriptionOf(invoice),
		coupon: text(at(invoice.discount, "coupon", "name")),
		coupon_id: text(at(invoice.discount, "coupon", "id")),
	};
	const rows: InvoiceLineRow[] = [];
	for (const raw of data) {
		const line = record(json(raw));
		if (!line) continue;
		const discounts = at(line, "discount_amounts");
		const discount = Array.isArray(discounts)
			? discounts.reduce<number>((sum, item) => sum + signed(at(item, "amount")), 0)
			: 0;
		const amount = Math.max(unsigned(line.amount) - discount, 0);
		const start = seconds(at(line, "period", "start")) ?? created ?? 0;
		const end = seconds(at(line, "period", "end")) ?? created ?? 0;
		const months = periodMonths(start, end);
		const currency = text(line.currency);
		const product =
			text(at(line, "price", "product")) ?? text(at(line, "pricing", "price_details", "product"));
		for (let k = 0; k < months; k++) {
			rows.push({
				...shared,
				invoice_item_id: text(line.id),
				month_index: k,
				period_months: months,
				timestamp: addMonthsUtc(start * 1000, k) / 1000,
				product_id: product,
				currency: currency === null ? null : currency.toUpperCase(),
				amount,
			});
		}
	}
	return rows;
}

/** The lines table, made with its columns where it is not there yet. */
async function ensureLinesTable(target: TableTarget): Promise<TableMetadata> {
	const { catalog, namespace, table } = target;
	const found = await catalog.findTable(namespace, table);
	if (found) return found.metadata;
	await catalog.createNamespace(namespace);
	try {
		const made = await catalog.createTable(namespace, table, {
			schema: {
				type: "struct",
				fields: INVOICE_LINE_COLUMNS.map((column, i) => ({
					id: i + 1,
					name: column.name,
					required: false,
					type: column.type,
				})),
			},
		});
		return made.metadata;
	} catch (error) {
		// Made meanwhile by another attempt: take it.
		const again = await catalog.findTable(namespace, table);
		if (!again) throw error;
		return again.metadata;
	}
}

/** What replacing invoices' lines did. */
export interface LinesReplaced {
	/** The invoices whose lines were replaced. */
	invoices: number;
	/** The rows their lines are now. */
	lines: number;
	/** Whether this call committed; false where `batch` already had. */
	committed: boolean;
}

/** The invoices given, by id, each its last: an invoice deleted, or with no `lines.data`, has none. */
function byInvoice(invoices: readonly Record<string, unknown>[]): Map<string, InvoiceLineRow[]> {
	const latest = new Map<string, InvoiceLineRow[]>();
	for (const invoice of invoices) {
		const id = text(invoice.id);
		if (id === null) continue;
		latest.set(id, invoice.deleted === true ? [] : invoiceLines(invoice));
	}
	return latest;
}

/** Whether a table has a commit made under `batch`: an attempt whose answer was lost made it. */
const madeAs = (metadata: TableMetadata, batch: string) =>
	(metadata.snapshots ?? []).some((snapshot) => snapshot.summary[BATCH_SUMMARY_KEY] === batch);

/** A write's files' name: `batch` made safe for a path. */
const fileName = (batch: string) => `lines-${batch.replaceAll(/[^A-Za-z0-9_-]/g, "_")}`;

/**
 * Replaces the lines of these invoices in their lines table, in one commit:
 * every earlier row of each invoice deleted, by `invoice_id`, and its lines
 * now added. Called by whatever wrote the Invoice rows a few at a time —
 * an append or incremental sync's batch, a webhook — with the rows it wrote,
 * as they were read; an invoice given twice is taken as its last, and one
 * marked `deleted` loses its lines. `batch` names the write: a commit
 * already made under it is not made again. The table is made by the first
 * call that has an invoice.
 */
export async function replaceInvoiceLines(
	target: TableTarget,
	invoices: readonly Record<string, unknown>[],
	batch: string,
): Promise<LinesReplaced> {
	const latest = byInvoice(invoices);
	if (latest.size === 0) return { invoices: 0, lines: 0, committed: false };
	const rows = [...latest.values()].flat();
	const metadata = await ensureLinesTable(target);
	// Its files are the table's, and stay as they are.
	if (madeAs(metadata, batch))
		return { invoices: latest.size, lines: rows.length, committed: false };
	const name = fileName(batch);
	const file: WrittenFile = await writeBatch(target, metadata, rows, name);
	const keys = [...latest.keys()].map((invoice_id) => ({ invoice_id }));
	const deletes = await writeKeys(target, metadata, keys, ["invoice_id"], name);
	const { committed } = await commitOnce(
		target,
		{ kind: "upsert", files: [file], deletes: [deletes] },
		batch,
	);
	return { invoices: latest.size, lines: rows.length, committed };
}

/**
 * Deletes these invoices' lines, in one commit, once per `batch`: what a
 * writer that learns an invoice is gone — deleted at Stripe, or no longer
 * found — calls, as `replaceInvoiceLines` with each marked `deleted`.
 */
export function removeInvoiceLines(
	target: TableTarget,
	invoiceIds: readonly string[],
	batch: string,
): Promise<LinesReplaced> {
	return replaceInvoiceLines(
		target,
		invoiceIds.map((id) => ({ id, deleted: true })),
		batch,
	);
}

/**
 * A full read's batch of invoices' lines, written as a data file of the
 * lines table and not yet part of it: a full refresh replaces its Invoice
 * table whole at its end, and the lines with it (`replaceAllInvoiceLines`),
 * so the lines of an invoice it no longer lists go too. Null where the
 * invoices have no lines. `name` is the batch's own, so a retried batch
 * writes the same file again.
 */
export async function stageInvoiceLines(
	target: TableTarget,
	invoices: readonly Record<string, unknown>[],
	name: string,
): Promise<WrittenFile | null> {
	const rows = [...byInvoice(invoices).values()].flat();
	if (rows.length === 0) return null;
	const metadata = await ensureLinesTable(target);
	return writeBatch(target, metadata, rows, fileName(name));
}

/**
 * The lines table replaced whole by a full read's staged files, in one
 * commit, once per `batch`: every invoice the read did not list is left
 * with no lines. Made where it is not there, empty where the read's invoices
 * had none, so the Invoice table it is beside always has it.
 */
export async function replaceAllInvoiceLines(
	target: TableTarget,
	files: readonly WrittenFile[],
	batch: string,
): Promise<{ committed: boolean }> {
	await ensureLinesTable(target);
	return commitOnce(target, { kind: "overwrite", files }, batch);
}

/**
 * Whether `batch` committed the lines table: a full read's staged files are
 * then the table's own, to be kept whatever fails after. Taken as so where
 * the catalog cannot say: a file left over costs less than a table that
 * cannot be read.
 */
export async function linesCommitted(target: TableTarget, batch: string): Promise<boolean> {
	try {
		const found = await target.catalog.findTable(target.namespace, target.table);
		return found !== null && madeAs(found.metadata, batch);
	} catch {
		return true;
	}
}
