/**
 * Where a project's forms are kept (API.md §5.65): one Durable Object a
 * project, `FormsDO`, in the customer's own
 * account, holding its form definitions, their submissions, the counts
 * that hold each sender and form to its rate, and the addresses verified to
 * be emailed submissions.
 *
 * - **Values sealed.** A submission's values are kept sealed by the
 *   deployment's `ENCRYPTION_KEY` (`forms.ts` seals them before they get
 *   here), bound to the submission, so a row moved to another opens to
 *   nothing. Only its field names, its time, its verdict and the visitor's
 *   distinct id are in the clear, for listing and erasure.
 * - **Erasable by email.** Each email address a submission holds is kept as
 *   a keyed hash (an HMAC under a key derived from `ENCRYPTION_KEY` and the
 *   project), never the plain address nor its plain hash, so a person who
 *   wrote to the site without ever being identified is erased by their
 *   address.
 * - **Kept as long as its form says**, 90 days unless set, spam 30: the
 *   alarm deletes each row past its time once a day, and the counts past
 *   their window.
 * - **Rate held where it is stored**: a submission is counted against each
 *   of its limits (`FormLimit`) in the same call that stores it, so the
 *   counts are exact, not a location's guess; one over any is refused and
 *   kept nowhere, so a flood fills no storage.
 *
 * `SqlFormStore` is the logic on any SQLite (`node:sqlite` in tests), and
 * `FormsDO` the object around it.
 */

import { DurableObject } from "cloudflare:workers";
import { objectSql } from "@plovent/schema";

import type { FormLayout } from "@plovent/schema/forms";

/** What a Durable Object's SQL is, as far as the store uses it. */
export interface FormSql {
	exec<T extends Record<string, SqlStorageValue>>(
		query: string,
		...bindings: unknown[]
	): { toArray(): T[] };
}

/** How a form takes Turnstile's verdict (§5.65). */
export type TurnstileMode = "auto" | "required" | "off";

/** Who may submit through the agents' path (§5.65). */
export type AgentMode = "off" | "signed" | "any";

/** A form's definition, as kept. */
export interface StoredForm {
	id: string;
	name: string;
	enabled: boolean;
	turnstile: TurnstileMode;
	agents: AgentMode;
	retention_days: number;
	spam_retention_days: number;
	/** Where a submission without script is sent after: a path on the site; null for the page it came from. */
	redirect: string | null;
	success_message?: string | null;
	/** The fields kept; null for any. Others are dropped and named. */
	fields: string[] | null;
	/** How it is drawn, its questions among `fields`; none for a form whose page is written by hand. */
	layout?: FormLayout | null;
	/** Fields the card and SSN check leaves alone. */
	unredacted_fields: string[];
	created_at: number;
	created_by: string;
	updated_at: number;
	/** When a Turnstile token from its page first passed: `auto` then asks every submission for one. */
	turnstile_seen_at?: number;
}

/** Why a submission is spam; null for none. */
export type SpamVerdict = "honeypot" | "turnstile" | "content";

/** A submission, as kept. */
export interface StoredSubmission {
	id: string;
	form: string;
	at: number;
	expires_at: number;
	spam: SpamVerdict | null;
	agent: boolean;
	distinct_id: string | null;
	/** Its values, sealed (`SecretBox`), bound to `submissionBinding`. */
	sealed: string;
	/** Its field names, in order. */
	fields: string[];
	/** What else was said of it: its page, its checks, what was redacted or dropped. */
	meta: Record<string, unknown>;
}

/** One count a submission is held to: at most `max` in each window of `window_ms`, by `key`. */
export interface FormLimit {
	key: string;
	window_ms: number;
	max: number;
}

/** A submission to take, its limits with it. */
export interface TakeInput {
	submission: StoredSubmission;
	/** Its email addresses' keyed hashes, for erasure by address. */
	email_keys: readonly string[];
	limits: readonly FormLimit[];
	now: number;
	/** A Turnstile token from its form's page passed: kept on the form, where it was not yet. */
	turnstile_seen?: boolean;
}

export type TakeResult =
	| { status: "taken" }
	| { status: "duplicate" }
	| { status: "limited"; retry_after_ms: number; key: string };

/** Which submissions a listing reads: those not spam, the spam alone, or all. */
export type SubmissionView = "inbox" | "spam" | "all";

export interface SubmissionQuery {
	form?: string | undefined;
	view: SubmissionView;
	/** Only those before this one, newest first: a page's cursor. */
	before?: { at: number; id: string } | undefined;
	limit: number;
}

/** A form's counts, by spam or not and by agent or not. */
export interface FormCount {
	form: string;
	spam: boolean;
	agent: boolean;
	count: number;
	last_at: number;
}

/** An address that may be emailed a form's submissions, once verified. */
export interface FormAddress {
	email: string;
	verified_at: number | null;
	created_at: number;
	created_by: string;
}

/** What the forms object answers (`FormsDO`), over RPC or in memory. */
export interface FormStore {
	listForms(): Promise<StoredForm[]>;
	getForm(id: string): Promise<StoredForm | null>;
	/** Writes a form, where it is as the caller read it (`expected` its `updated_at`, null for none). */
	putForm(form: StoredForm, expected: number | null): Promise<boolean>;
	deleteForm(id: string): Promise<number>;
	take(input: TakeInput): Promise<TakeResult>;
	listSubmissions(query: SubmissionQuery): Promise<StoredSubmission[]>;
	getSubmission(id: string): Promise<StoredSubmission | null>;
	/** Marks one spam or not, kept as long as its new verdict says. */
	markSpam(id: string, spam: SpamVerdict | null, expiresAt: number): Promise<boolean>;
	deleteSubmissions(ids: readonly string[]): Promise<number>;
	eraseDistinctIds(ids: readonly string[]): Promise<number>;
	eraseEmailKeys(keys: readonly string[]): Promise<number>;
	counts(): Promise<FormCount[]>;
	putAddress(
		email: string,
		token: { hash: string; expires_at: number },
		now: number,
		by: string,
	): Promise<FormAddress>;
	verifyAddress(tokenHash: string, now: number): Promise<string | null>;
	listAddresses(): Promise<FormAddress[]>;
	removeAddress(email: string): Promise<boolean>;
	/** Deletes what is past its time; whether anything is left to delete later. */
	purge(now: number): Promise<boolean>;
}

/** What a submission's values are sealed to: the project, form and submission together. */
export const submissionBinding = (project: string, form: string, id: string): string =>
	`form:${project}:${form}:${id}`;

const SCHEMA = [
	"CREATE TABLE IF NOT EXISTS forms (id TEXT PRIMARY KEY, doc TEXT NOT NULL, updated_at INTEGER NOT NULL)",
	`CREATE TABLE IF NOT EXISTS submissions (
		id TEXT PRIMARY KEY, form TEXT NOT NULL, at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
		spam TEXT, agent INTEGER NOT NULL, distinct_id TEXT, sealed TEXT NOT NULL,
		fields TEXT NOT NULL, meta TEXT NOT NULL)`,
	"CREATE INDEX IF NOT EXISTS submissions_at ON submissions (at, id)",
	"CREATE INDEX IF NOT EXISTS submissions_form_at ON submissions (form, at, id)",
	"CREATE INDEX IF NOT EXISTS submissions_expiry ON submissions (expires_at)",
	"CREATE INDEX IF NOT EXISTS submissions_distinct ON submissions (distinct_id)",
	`CREATE TABLE IF NOT EXISTS submission_emails (
		key TEXT NOT NULL, submission TEXT NOT NULL, PRIMARY KEY (key, submission))`,
	"CREATE INDEX IF NOT EXISTS submission_emails_submission ON submission_emails (submission)",
	`CREATE TABLE IF NOT EXISTS hits (
		key TEXT NOT NULL, slot INTEGER NOT NULL, n INTEGER NOT NULL, ends INTEGER NOT NULL,
		PRIMARY KEY (key, slot))`,
	"CREATE INDEX IF NOT EXISTS hits_ends ON hits (ends)",
	`CREATE TABLE IF NOT EXISTS addresses (
		email TEXT PRIMARY KEY, verified_at INTEGER, token_hash TEXT, token_expires INTEGER,
		created_at INTEGER NOT NULL, created_by TEXT NOT NULL)`,
	"CREATE INDEX IF NOT EXISTS addresses_token ON addresses (token_hash)",
];

/** Values bound to one statement, well within a Durable Object's 100. */
const CHUNK = 90;

const chunks = <T>(items: readonly T[]): T[][] => {
	const out: T[][] = [];
	for (let at = 0; at < items.length; at += CHUNK) out.push(items.slice(at, at + CHUNK));
	return out;
};

const marks = (count: number) => Array.from({ length: count }, () => "?").join(", ");

interface SubmissionRow extends Record<string, SqlStorageValue> {
	id: string;
	form: string;
	at: number;
	expires_at: number;
	spam: string | null;
	agent: number;
	distinct_id: string | null;
	sealed: string;
	fields: string;
	meta: string;
}

const submissionOf = (row: SubmissionRow): StoredSubmission => ({
	id: row.id,
	form: row.form,
	at: row.at,
	expires_at: row.expires_at,
	spam: row.spam as SpamVerdict | null,
	agent: row.agent === 1,
	distinct_id: row.distinct_id,
	sealed: row.sealed,
	fields: JSON.parse(row.fields) as string[],
	meta: JSON.parse(row.meta) as Record<string, unknown>,
});

/** The forms store's logic, on any SQLite a Durable Object's `sql` stands for. */
export class SqlFormStore implements FormStore {
	private ready = false;
	private readonly sql: FormSql;

	constructor(sql: FormSql) {
		this.sql = sql;
	}

	private schema(): void {
		if (this.ready) return;
		for (const statement of SCHEMA) this.sql.exec(statement);
		this.ready = true;
	}

	async listForms(): Promise<StoredForm[]> {
		this.schema();
		return this.sql
			.exec<{ doc: string }>("SELECT doc FROM forms ORDER BY id")
			.toArray()
			.map((row) => JSON.parse(row.doc) as StoredForm);
	}

	async getForm(id: string): Promise<StoredForm | null> {
		this.schema();
		const [row] = this.sql
			.exec<{ doc: string }>("SELECT doc FROM forms WHERE id = ?", id)
			.toArray();
		return row ? (JSON.parse(row.doc) as StoredForm) : null;
	}

	async putForm(form: StoredForm, expected: number | null): Promise<boolean> {
		this.schema();
		const [row] = this.sql
			.exec<{ updated_at: number }>("SELECT updated_at FROM forms WHERE id = ?", form.id)
			.toArray();
		if ((row?.updated_at ?? null) !== expected) return false;
		this.sql.exec(
			"INSERT INTO forms (id, doc, updated_at) VALUES (?, ?, ?) ON CONFLICT (id) DO UPDATE SET doc = excluded.doc, updated_at = excluded.updated_at",
			form.id,
			JSON.stringify(form),
			form.updated_at,
		);
		return true;
	}

	async deleteForm(id: string): Promise<number> {
		this.schema();
		const ids = this.sql
			.exec<{ id: string }>("SELECT id FROM submissions WHERE form = ?", id)
			.toArray()
			.map((row) => row.id);
		const deleted = this.deleteRows(ids);
		this.sql.exec("DELETE FROM forms WHERE id = ?", id);
		return deleted;
	}

	async take(input: TakeInput): Promise<TakeResult> {
		this.schema();
		const { submission, now } = input;
		// The same submission again (a retry, a replayed token): taken already, never counted twice.
		const [kept] = this.sql
			.exec<{ id: string }>("SELECT id FROM submissions WHERE id = ?", submission.id)
			.toArray();
		if (kept) return { status: "duplicate" };
		// Every limit read before any is counted: one over refuses it, and counts nothing.
		for (const limit of input.limits) {
			const slot = Math.floor(now / limit.window_ms);
			const [hit] = this.sql
				.exec<{ n: number }>("SELECT n FROM hits WHERE key = ? AND slot = ?", limit.key, slot)
				.toArray();
			if ((hit?.n ?? 0) >= limit.max) {
				return {
					status: "limited",
					retry_after_ms: (slot + 1) * limit.window_ms - now,
					key: limit.key,
				};
			}
		}
		for (const limit of input.limits) {
			const slot = Math.floor(now / limit.window_ms);
			this.sql.exec(
				"INSERT INTO hits (key, slot, n, ends) VALUES (?, ?, 1, ?) ON CONFLICT (key, slot) DO UPDATE SET n = n + 1",
				limit.key,
				slot,
				(slot + 1) * limit.window_ms,
			);
		}
		this.sql.exec(
			"INSERT INTO submissions (id, form, at, expires_at, spam, agent, distinct_id, sealed, fields, meta) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			submission.id,
			submission.form,
			submission.at,
			submission.expires_at,
			submission.spam,
			submission.agent ? 1 : 0,
			submission.distinct_id,
			submission.sealed,
			JSON.stringify(submission.fields),
			JSON.stringify(submission.meta),
		);
		for (const key of new Set(input.email_keys)) {
			this.sql.exec(
				"INSERT OR IGNORE INTO submission_emails (key, submission) VALUES (?, ?)",
				key,
				submission.id,
			);
		}
		// Its `updated_at` left as it was: a person's change read before this is still theirs to write.
		if (input.turnstile_seen)
			this.sql.exec(
				"UPDATE forms SET doc = json_set(doc, '$.turnstile_seen_at', ?) WHERE id = ? AND json_extract(doc, '$.turnstile_seen_at') IS NULL",
				now,
				submission.form,
			);
		return { status: "taken" };
	}

	async listSubmissions(query: SubmissionQuery): Promise<StoredSubmission[]> {
		this.schema();
		const where: string[] = [];
		const bindings: unknown[] = [];
		if (query.form !== undefined) {
			where.push("form = ?");
			bindings.push(query.form);
		}
		if (query.view === "inbox") where.push("spam IS NULL");
		if (query.view === "spam") where.push("spam IS NOT NULL");
		if (query.before) {
			where.push("(at < ? OR (at = ? AND id < ?))");
			bindings.push(query.before.at, query.before.at, query.before.id);
		}
		const clause = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
		return this.sql
			.exec<SubmissionRow>(
				`SELECT * FROM submissions ${clause} ORDER BY at DESC, id DESC LIMIT ?`,
				...bindings,
				query.limit,
			)
			.toArray()
			.map(submissionOf);
	}

	async getSubmission(id: string): Promise<StoredSubmission | null> {
		this.schema();
		const [row] = this.sql
			.exec<SubmissionRow>("SELECT * FROM submissions WHERE id = ?", id)
			.toArray();
		return row ? submissionOf(row) : null;
	}

	async markSpam(id: string, spam: SpamVerdict | null, expiresAt: number): Promise<boolean> {
		this.schema();
		const [row] = this.sql
			.exec<{ id: string }>("SELECT id FROM submissions WHERE id = ?", id)
			.toArray();
		if (!row) return false;
		this.sql.exec(
			"UPDATE submissions SET spam = ?, expires_at = ? WHERE id = ?",
			spam,
			expiresAt,
			id,
		);
		return true;
	}

	/** Deletes the submissions, their email keys with them; how many there were. */
	private deleteRows(ids: readonly string[]): number {
		let deleted = 0;
		for (const part of chunks([...new Set(ids)])) {
			const found = this.sql
				.exec<{ id: string }>(
					`SELECT id FROM submissions WHERE id IN (${marks(part.length)})`,
					...part,
				)
				.toArray().length;
			this.sql.exec(`DELETE FROM submissions WHERE id IN (${marks(part.length)})`, ...part);
			this.sql.exec(
				`DELETE FROM submission_emails WHERE submission IN (${marks(part.length)})`,
				...part,
			);
			deleted += found;
		}
		return deleted;
	}

	async deleteSubmissions(ids: readonly string[]): Promise<number> {
		this.schema();
		return this.deleteRows(ids);
	}

	async eraseDistinctIds(ids: readonly string[]): Promise<number> {
		this.schema();
		const found: string[] = [];
		for (const part of chunks([...new Set(ids)])) {
			for (const row of this.sql
				.exec<{ id: string }>(
					`SELECT id FROM submissions WHERE distinct_id IN (${marks(part.length)})`,
					...part,
				)
				.toArray())
				found.push(row.id);
		}
		return this.deleteRows(found);
	}

	async eraseEmailKeys(keys: readonly string[]): Promise<number> {
		this.schema();
		const found: string[] = [];
		for (const part of chunks([...new Set(keys)])) {
			for (const row of this.sql
				.exec<{ submission: string }>(
					`SELECT submission FROM submission_emails WHERE key IN (${marks(part.length)})`,
					...part,
				)
				.toArray())
				found.push(row.submission);
		}
		return this.deleteRows(found);
	}

	async counts(): Promise<FormCount[]> {
		this.schema();
		return this.sql
			.exec<{ form: string; spam: number; agent: number; count: number; last_at: number }>(
				`SELECT form, spam IS NOT NULL AS spam, agent, COUNT(*) AS count, MAX(at) AS last_at
				 FROM submissions GROUP BY form, spam IS NOT NULL, agent ORDER BY form`,
			)
			.toArray()
			.map((row) => ({
				form: row.form,
				spam: row.spam === 1,
				agent: row.agent === 1,
				count: row.count,
				last_at: row.last_at,
			}));
	}

	async putAddress(
		email: string,
		token: { hash: string; expires_at: number },
		now: number,
		by: string,
	): Promise<FormAddress> {
		this.schema();
		this.sql.exec(
			`INSERT INTO addresses (email, verified_at, token_hash, token_expires, created_at, created_by)
			 VALUES (?, NULL, ?, ?, ?, ?)
			 ON CONFLICT (email) DO UPDATE SET token_hash = excluded.token_hash, token_expires = excluded.token_expires`,
			email,
			token.hash,
			token.expires_at,
			now,
			by,
		);
		return (await this.listAddresses()).find((one) => one.email === email) as FormAddress;
	}

	async verifyAddress(tokenHash: string, now: number): Promise<string | null> {
		this.schema();
		const [row] = this.sql
			.exec<{ email: string; token_expires: number | null }>(
				"SELECT email, token_expires FROM addresses WHERE token_hash = ?",
				tokenHash,
			)
			.toArray();
		if (!row || row.token_expires === null || row.token_expires <= now) return null;
		// A link works once: its token is gone with the verifying.
		this.sql.exec(
			"UPDATE addresses SET verified_at = ?, token_hash = NULL, token_expires = NULL WHERE email = ?",
			now,
			row.email,
		);
		return row.email;
	}

	async listAddresses(): Promise<FormAddress[]> {
		this.schema();
		return this.sql
			.exec<{ email: string; verified_at: number | null; created_at: number; created_by: string }>(
				"SELECT email, verified_at, created_at, created_by FROM addresses ORDER BY email",
			)
			.toArray()
			.map((row) => ({ ...row }));
	}

	async removeAddress(email: string): Promise<boolean> {
		this.schema();
		const [row] = this.sql
			.exec<{ email: string }>("SELECT email FROM addresses WHERE email = ?", email)
			.toArray();
		this.sql.exec("DELETE FROM addresses WHERE email = ?", email);
		return row !== undefined;
	}

	async purge(now: number): Promise<boolean> {
		this.schema();
		for (;;) {
			const expired = this.sql
				.exec<{ id: string }>(
					"SELECT id FROM submissions WHERE expires_at <= ? ORDER BY expires_at LIMIT ?",
					now,
					CHUNK,
				)
				.toArray()
				.map((row) => row.id);
			if (expired.length === 0) break;
			this.deleteRows(expired);
		}
		this.sql.exec("DELETE FROM hits WHERE ends <= ?", now);
		// A link never followed: the address it was for, unverified, goes with it.
		this.sql.exec(
			"DELETE FROM addresses WHERE verified_at IS NULL AND token_expires IS NOT NULL AND token_expires <= ?",
			now,
		);
		const [left] = this.sql
			.exec<{ n: number }>(
				"SELECT (SELECT COUNT(*) FROM submissions) + (SELECT COUNT(*) FROM hits) + (SELECT COUNT(*) FROM addresses WHERE verified_at IS NULL) AS n",
			)
			.toArray();
		return (left?.n ?? 0) > 0;
	}
}

/** How often the object deletes what is past its time. */
export const FORMS_PURGE_MS = 24 * 3_600_000;

/**
 * A project's forms (`FORMS`, one object a project by its id): the store's
 * RPC methods, each a call; and its alarm, once a day while it holds
 * anything, deleting what is past its time.
 */
export class FormsDO extends DurableObject {
	private held: SqlFormStore | null = null;

	private get store(): SqlFormStore {
		return (this.held ??= new SqlFormStore(objectSql(this.ctx.storage.sql, this.env)));
	}

	/** The alarm set, where none is: the next purge, a day on. */
	private async purgeLater(now: number): Promise<void> {
		if ((await this.ctx.storage.getAlarm()) === null)
			await this.ctx.storage.setAlarm(now + FORMS_PURGE_MS);
	}

	listForms() {
		return this.store.listForms();
	}
	getForm(id: string) {
		return this.store.getForm(id);
	}
	putForm(form: StoredForm, expected: number | null) {
		return this.store.putForm(form, expected);
	}
	deleteForm(id: string) {
		return this.store.deleteForm(id);
	}
	async take(input: TakeInput): Promise<TakeResult> {
		const taken = await this.store.take(input);
		await this.purgeLater(input.now);
		return taken;
	}
	listSubmissions(query: SubmissionQuery) {
		return this.store.listSubmissions(query);
	}
	getSubmission(id: string) {
		return this.store.getSubmission(id);
	}
	markSpam(id: string, spam: SpamVerdict | null, expiresAt: number) {
		return this.store.markSpam(id, spam, expiresAt);
	}
	deleteSubmissions(ids: readonly string[]) {
		return this.store.deleteSubmissions(ids);
	}
	eraseDistinctIds(ids: readonly string[]) {
		return this.store.eraseDistinctIds(ids);
	}
	eraseEmailKeys(keys: readonly string[]) {
		return this.store.eraseEmailKeys(keys);
	}
	counts() {
		return this.store.counts();
	}
	async putAddress(
		email: string,
		token: { hash: string; expires_at: number },
		now: number,
		by: string,
	) {
		const address = await this.store.putAddress(email, token, now, by);
		await this.purgeLater(now);
		return address;
	}
	verifyAddress(tokenHash: string, now: number) {
		return this.store.verifyAddress(tokenHash, now);
	}
	listAddresses() {
		return this.store.listAddresses();
	}
	removeAddress(email: string) {
		return this.store.removeAddress(email);
	}
	purge(now: number) {
		return this.store.purge(now);
	}

	override async alarm(): Promise<void> {
		const now = Date.now();
		if (await this.store.purge(now)) await this.ctx.storage.setAlarm(now + FORMS_PURGE_MS);
	}
}

/** A project's forms object, as the store it is (`FORMS` by the project's id). */
export function objectForms(
	namespace: DurableObjectNamespace<FormsDO>,
	project: string,
): FormStore {
	return namespace.getByName(project) as unknown as FormStore;
}
