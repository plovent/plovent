/**
 * Writes the stored state refuses, for annotations, notebooks and recording
 * playlists: thrown inside the write's transaction, which then keeps
 * nothing, and answered as the refusal — in PostHog's words where PostHog
 * has them. A save behind the stored version is refused with what it missed
 * (`extra`), as PostHog's `markdown_save` answers its 409.
 */

import type { Transact } from "./sql.ts";

export interface LibraryRefusal {
	status: 400 | 404 | 409 | 410;
	code: string;
	detail: string;
	/** The field at fault. */
	attr?: string;
	/** What more there is to say: a 409's missed updates. */
	extra?: Record<string, unknown>;
}

/** What a write answers: what it made or changed, or why it was refused. */
export type Outcome<T> = T | { refused: LibraryRefusal };

/** A refusal thrown out of a write's transaction. */
export class Refused extends Error {
	readonly refusal: LibraryRefusal;
	constructor(refusal: LibraryRefusal) {
		super(refusal.detail);
		this.refusal = refusal;
	}
}

export const refuse = (
	status: LibraryRefusal["status"],
	code: string,
	detail: string,
	attr?: string,
	extra?: Record<string, unknown>,
): Refused =>
	new Refused({
		status,
		code,
		detail,
		...(attr === undefined ? {} : { attr }),
		...(extra === undefined ? {} : { extra }),
	});

/** A write as one transaction, a refusal answered rather than thrown. */
export function written<T>(transact: Transact, work: () => T): Outcome<T> {
	try {
		return transact(work);
	} catch (error) {
		if (error instanceof Refused) return { refused: error.refusal };
		throw error;
	}
}

/** Whether a write was refused. */
export const isRefused = <T>(outcome: Outcome<T>): outcome is { refused: LibraryRefusal } =>
	typeof outcome === "object" && outcome !== null && "refused" in outcome;
