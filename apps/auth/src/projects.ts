/**
 * The projects a person acts on, in a deployment of several (API.md §3.2):
 * kept on their user as their `scopes` are, space-separated, `*` for every
 * one; none kept, the deployment's default. Every token issued to them
 * carries them as its `projects` claim, which the MCP endpoint hands the API.
 */

/** A project's id, or `*` for every one, as the API takes them. */
export const PROJECT = /^(\*|[A-Za-z0-9][A-Za-z0-9_.-]{0,63})$/;

/** Projects as a user keeps them: each once, in order, and `*` alone where it is among them. */
export function keptProjects(projects: Iterable<string>): string {
	const unique = [...new Set(projects)];
	return unique.includes("*") ? "*" : unique.join(" ");
}

/** A user's projects, as kept: null where none are, which is the default's. */
export function parseProjects(value: unknown): string[] | null {
	return typeof value === "string" ? value.split(/\s+/).filter(Boolean) : null;
}

/** Whether every one of `wanted` is among `own`, or `own` is every project. */
export function within(own: readonly string[], wanted: readonly string[]): boolean {
	return own.includes("*") || wanted.every((id) => id !== "*" && own.includes(id));
}

/** Projects as a sentence names them. */
export function describeProjects(projects: readonly string[] | null): string {
	if (projects === null) return "the default project";
	if (projects.includes("*")) return "every project";
	if (projects.length === 0) return "no project";
	const named = projects.map((id) => `“${id}”`);
	return `${named.length === 1 ? "the project" : "the projects"} ${
		named.length === 1 ? named[0] : `${named.slice(0, -1).join(", ")} and ${named.at(-1)}`
	}`;
}
