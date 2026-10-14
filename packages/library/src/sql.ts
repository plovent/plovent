/**
 * The SQL the library's object runs, which `node:sqlite` can stand in for in
 * tests, and how a write of several statements is made one: the object's
 * `transactionSync`, or savepoints where there is none.
 */

/** A Durable Object's SQL, the part of it this reads and writes. */
export interface Sql {
	exec<T extends Record<string, SqlStorageValue>>(
		query: string,
		...bindings: unknown[]
	): { toArray(): T[] };
}

/**
 * Runs `write` as one transaction: all of it, or, where it throws, none of
 * it. A Durable Object's is `ctx.storage.transactionSync`.
 */
export type Transact = <T>(write: () => T) => T;

/**
 * Transactions as savepoints, for SQL that takes them: `node:sqlite` in
 * tests. A Durable Object's SQL refuses them, and has `transactionSync`.
 */
export function savepoints(sql: Sql): Transact {
	let depth = 0;
	return <T>(write: () => T): T => {
		const name = `library_${++depth}`;
		sql.exec(`SAVEPOINT ${name}`);
		try {
			const done = write();
			sql.exec(`RELEASE ${name}`);
			return done;
		} catch (error) {
			sql.exec(`ROLLBACK TO ${name}`);
			sql.exec(`RELEASE ${name}`);
			throw error;
		} finally {
			depth--;
		}
	};
}

/** A row's JSON column, read back. */
export const parsed = <T>(text: string | null | undefined, fallback: T): T =>
	text === null || text === undefined ? fallback : (JSON.parse(text) as T);

/** `?, ?, ?` for a list's bindings. */
export const marks = (values: readonly unknown[]): string => values.map(() => "?").join(", ");
