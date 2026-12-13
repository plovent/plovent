/**
 * AI visibility's prompts (API.md §5.72): the questions a buyer might ask
 * an answer engine, each asked of every engine turned on once a day. Kept
 * by the project's library object, one row a prompt, as campaign links are.
 *
 * - **Active up to the project's cap** (`ai_visibility_prompts`, 25 unless
 *   set, 100 at most): a prompt added or brought back past it is refused,
 *   so the day's calls stay bounded.
 * - **Archived, never deleted**: its checks stay in `ai_visibility_checks`
 *   under its id; archived, it is asked no more.
 * - **One active prompt a text**, in any case and spacing.
 *
 * What a prompt may hold is the API's to check
 * (`packages/api/src/aivisibility.ts`).
 */

import type { Writer } from "./object.ts";
import { type Outcome, refuse, written } from "./refusals.ts";
import type { Sql, Transact } from "./sql.ts";

/** The prompts' table, as migration 23 makes it. */
export const VISIBILITY_PROMPT_TABLES: readonly string[] = [
	`CREATE TABLE ai_visibility_prompts (
		id TEXT PRIMARY KEY,
		text TEXT NOT NULL,
		archived INTEGER NOT NULL DEFAULT 0,
		agent_made INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL,
		created_by TEXT NOT NULL,
		updated_at INTEGER NOT NULL,
		updated_by TEXT NOT NULL
	)`,
	"CREATE INDEX ai_visibility_prompts_by_made ON ai_visibility_prompts (created_at, id)",
];

/** How many prompts a project keeps, archived ones too: a new one past it is refused. */
export const MAX_VISIBILITY_PROMPTS = 1_000;

export interface StoredVisibilityPrompt {
	id: string;
	text: string;
	archived: boolean;
	/** A limited credential made it (API.md §5.45). */
	agent_made: boolean;
	/** Epoch ms. */
	created_at: number;
	created_by: string;
	updated_at: number;
	updated_by: string;
}

/** A prompt to add: its id the API's, and the project's cap of active prompts. */
export type NewVisibilityPrompt = { id: string; text: string; cap: number } & Writer;

/** A change: archived or brought back (within the cap), or its text. */
export type VisibilityPromptChange = { archived?: boolean; text?: string; cap: number } & Writer;

export type VisibilityPromptOutcome = Outcome<{ prompt: StoredVisibilityPrompt }>;

interface PromptRow extends Record<string, SqlStorageValue> {
	id: string;
	text: string;
	archived: number;
	agent_made: number;
	created_at: number;
	created_by: string;
	updated_at: number;
	updated_by: string;
}

const promptOf = (row: PromptRow): StoredVisibilityPrompt => ({
	id: row.id,
	text: row.text,
	archived: row.archived === 1,
	agent_made: row.agent_made === 1,
	created_at: row.created_at,
	created_by: row.created_by,
	updated_at: row.updated_at,
	updated_by: row.updated_by,
});

/** A text as two prompts are compared: case and runs of space ignored. */
const sameText = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

/** The prompts' writes and reads, over the object's SQL: each write one transaction. */
export class VisibilityPrompts {
	private readonly sql: Sql;
	private readonly transact: Transact;

	constructor(sql: Sql, transact: Transact) {
		this.sql = sql;
		this.transact = transact;
	}

	get(id: string): StoredVisibilityPrompt | null {
		const row = this.sql
			.exec<PromptRow>("SELECT * FROM ai_visibility_prompts WHERE id = ?", id)
			.toArray()[0];
		return row ? promptOf(row) : null;
	}

	/** The prompts, oldest first: the active ones alone unless `archived`. */
	list(archived = false): StoredVisibilityPrompt[] {
		return this.sql
			.exec<PromptRow>(
				`SELECT * FROM ai_visibility_prompts${archived ? "" : " WHERE archived = 0"}
				 ORDER BY created_at, id`,
			)
			.toArray()
			.map(promptOf);
	}

	private active(): number {
		return (
			this.sql
				.exec<{ n: number }>("SELECT count(*) AS n FROM ai_visibility_prompts WHERE archived = 0")
				.toArray()[0]?.n ?? 0
		);
	}

	private refuseTaken(text: string, except: string | null): void {
		const taken = this.list().find(
			(prompt) => prompt.id !== except && sameText(prompt.text) === sameText(text),
		);
		if (taken)
			throw refuse(409, "prompt_exists", `An active prompt asks this already: ${taken.id}`, "text");
	}

	private refuseFull(cap: number): void {
		if (this.active() >= cap)
			throw refuse(
				409,
				"too_many_prompts",
				`The project asks ${cap} prompts at most (the \`ai_visibility_prompts\` setting): archive one first, or raise the setting (100 at most)`,
			);
	}

	/** A prompt added. Refused where the cap is reached, the text is an active prompt's, or the project is full. */
	create(input: NewVisibilityPrompt): VisibilityPromptOutcome {
		return written(this.transact, () => {
			this.refuseFull(input.cap);
			this.refuseTaken(input.text, null);
			const kept =
				this.sql.exec<{ n: number }>("SELECT count(*) AS n FROM ai_visibility_prompts").toArray()[0]
					?.n ?? 0;
			if (kept >= MAX_VISIBILITY_PROMPTS)
				throw refuse(
					409,
					"too_many_prompts",
					`A project keeps ${MAX_VISIBILITY_PROMPTS.toLocaleString("en")} prompts at most, archived ones too`,
				);
			this.sql.exec(
				`INSERT INTO ai_visibility_prompts
					(id, text, archived, agent_made, created_at, created_by, updated_at, updated_by)
				 VALUES (?, ?, 0, ?, ?, ?, ?, ?)`,
				input.id,
				input.text,
				input.agent === true ? 1 : 0,
				input.now,
				input.by,
				input.now,
				input.by,
			);
			return { prompt: this.get(input.id) as StoredVisibilityPrompt };
		});
	}

	/** A prompt changed. Null for no such prompt; one brought back past the cap is refused. */
	update(id: string, change: VisibilityPromptChange): VisibilityPromptOutcome | null {
		return written(this.transact, () => {
			const before = this.get(id);
			if (!before) return null;
			const archived = change.archived ?? before.archived;
			const text = change.text ?? before.text;
			if (before.archived && !archived) this.refuseFull(change.cap);
			if (!archived) this.refuseTaken(text, id);
			this.sql.exec(
				"UPDATE ai_visibility_prompts SET text = ?, archived = ?, updated_at = ?, updated_by = ? WHERE id = ?",
				text,
				archived ? 1 : 0,
				change.now,
				change.by,
				id,
			);
			return { prompt: this.get(id) as StoredVisibilityPrompt };
		});
	}
}
