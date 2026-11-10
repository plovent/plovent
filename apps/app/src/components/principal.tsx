/**
 * Who made something, by the id it keeps (`created_by`): their name, as the
 * API's directory of principals has it (API.md §5.51) — a person's name, a
 * token's label, `ADMIN_TOKEN` — and "You" for the person signed in, by the
 * id discovery says the app asks as. An id nobody wrote with stays itself,
 * in the monospace face ids are set in.
 *
 * Every id asked for in one tick goes in one request a project, so a list of
 * makers asks once.
 */

import { useQuery } from "@tanstack/react-query";

import { listPrincipals, type PrincipalLabel } from "../lib/api.ts";
import { discovery } from "../lib/queries.ts";
import { Mono } from "./cards.tsx";

/** The most ids one request asks for, as the API takes them. */
const PER_REQUEST = 100;

interface Waiter {
	resolve: (principal: PrincipalLabel) => void;
	reject: (error: unknown) => void;
}

/** The ids waiting to be asked for, by project, each with whoever waits on it. */
const waiting = new Map<string, Map<string, Waiter[]>>();

/** What each of a project's waiting ids answered, asked together. */
async function flush(project: string) {
	const batch = waiting.get(project);
	waiting.delete(project);
	if (!batch) return;
	const ids = [...batch.keys()];
	for (let i = 0; i < ids.length; i += PER_REQUEST) {
		const chunk = ids.slice(i, i + PER_REQUEST);
		try {
			const found = new Map((await listPrincipals(project, chunk)).map((one) => [one.id, one]));
			for (const id of chunk)
				for (const waiter of batch.get(id) ?? [])
					waiter.resolve(found.get(id) ?? { id, label: id, known: false });
		} catch (error) {
			for (const id of chunk) for (const waiter of batch.get(id) ?? []) waiter.reject(error);
		}
	}
}

/** One principal, asked for with every other asked in the same tick. */
export function principalOf(project: string, id: string): Promise<PrincipalLabel> {
	return new Promise((resolve, reject) => {
		let batch = waiting.get(project);
		if (!batch) {
			batch = new Map();
			waiting.set(project, batch);
			setTimeout(() => void flush(project), 0);
		}
		batch.set(id, [...(batch.get(id) ?? []), { resolve, reject }]);
	});
}

/** Who an id is: it changes only when they write with a new label. */
export const principal = (project: string, id: string) => ({
	queryKey: ["principals", project, id] as const,
	queryFn: () => principalOf(project, id),
	staleTime: 10 * 60_000,
});

/** A maker's id shown as who they are; "You" for the person signed in. */
export function Principal({ project, id }: { project: string; id: string | null | undefined }) {
	const me = useQuery(discovery()).data?.token.id;
	const asked = id !== null && id !== undefined && id !== "" && id !== me;
	const { data, isPending, isError } = useQuery({
		...principal(project, id ?? ""),
		enabled: asked,
	});
	if (id === null || id === undefined || id === "") return <>—</>;
	if (id === me) return <span title={id}>You</span>;
	if (data?.known) return <span title={id}>{data.label}</span>;
	// Asked, and not yet answered: nothing, rather than an id that turns into a name.
	if (isPending && !isError)
		return (
			<span className="text-kumo-subtle" aria-busy="true">
				…
			</span>
		);
	return <Mono>{id}</Mono>;
}
