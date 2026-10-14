/**
 * PostHog's actions (API.md §5.14): kept with the project's flags and
 * cohorts, checked when written, and named by questions in place of an
 * event. A question's actions are fetched before it is read, like its
 * cohorts, and each step's filters read as the question's own are, on its
 * clock. `@plovent/query`'s `actions.ts` makes the SQL.
 */

import type { ActionFields, ActionStepFields, FlagStore, StoredAction } from "@plovent/flags";
import {
	type ActionSpec,
	type ActionStep,
	actionNames,
	checkSelector,
	type FilterNode,
	FilterProblem,
	parseSelector,
	patternOf,
	perLine,
	selectorRegex,
} from "@plovent/query";
import type * as v from "valibot";
import { ApiError, invalid } from "./errors.ts";
import { checkFilters, type FilterContext, readFilters } from "./filters.ts";
import { matches, one, readParams } from "./params.ts";
import type { ActionRequest, ActionStep as ActionStepInput, Filters } from "./schema.ts";
import type { Clock } from "./time.ts";

export type Actions = ReadonlyMap<number, StoredAction>;

/**
 * Every action a question names: `"action": id` on a series, step,
 * exclusion, entity or goal, and a behavioral filter's `key` with
 * `"event_type": "actions"`.
 */
export function actionIdsIn(value: unknown): number[] {
	const ids = new Set<number>();
	const walk = (node: unknown) => {
		if (Array.isArray(node)) {
			node.forEach(walk);
			return;
		}
		if (node === null || typeof node !== "object") return;
		const record = node as Record<string, unknown>;
		if (Number.isSafeInteger(record.action)) ids.add(record.action as number);
		if (
			record.type === "behavioral" &&
			record.event_type === "actions" &&
			Number.isSafeInteger(record.key)
		) {
			ids.add(record.key as number);
		}
		for (const child of Object.values(record)) walk(child);
	};
	walk(value);
	return [...ids];
}

/** The actions named, as they are now; one that is not there is left out, and reading says so. */
export async function loadActions(ids: readonly number[], store: FlagStore): Promise<Actions> {
	if (ids.length === 0) return new Map();
	const wanted = new Set(ids);
	return new Map(
		(await store.listActions())
			.filter((action) => wanted.has(action.id))
			.map((action) => [action.id, action]),
	);
}

// ---------------------------------------------------------------------------
// Written: checked as a question will read it, and kept as PostHog keeps it.

type StepInput = v.InferOutput<typeof ActionStepInput>;

/**
 * A step as PostHog keeps one (`asdict(ActionStepJSON(**step))`): every
 * field, null where not sent, and `url_matching` `contains` unless sent.
 */
function keptStep(step: StepInput): ActionStepFields {
	return {
		event: step.event ?? null,
		url: step.url ?? null,
		url_matching: step.url_matching === undefined ? "contains" : step.url_matching,
		tag_name: step.tag_name ?? null,
		text: step.text ?? null,
		text_matching: step.text_matching ?? null,
		href: step.href ?? null,
		href_matching: step.href_matching ?? null,
		selector: step.selector ?? null,
		properties: step.properties ?? null,
	};
}

/** What a filter or pattern found wrong, as the API says it. */
function readable<T>(read: () => T): T {
	try {
		return read();
	} catch (error) {
		if (error instanceof FilterProblem) throw invalid(error.code, error.message, error.attr);
		throw error;
	}
}

/**
 * An action's fields, checked as a question will read them: a name that is
 * not blank, as PostHog's, each pattern one R2 SQL runs, each selector read,
 * each filter one a question can read. What is not built is refused here,
 * rather than by every question that names the action.
 */
export function actionFieldsOf(
	given: Partial<v.InferOutput<typeof ActionRequest>>,
	clock: Clock,
): ActionFields {
	if (given.name !== undefined && given.name.trim() === "") {
		throw invalid("invalid_value", "`name` must not be blank", "name");
	}
	const steps = given.steps?.map((step, i) => {
		const at = `steps[${i}]`;
		const kept = keptStep(step);
		const { url, href, text, tag_name: tag, selector } = kept;
		if (url && kept.url_matching === "regex") readable(() => patternOf(url, `${at}.url`));
		if (text && kept.text_matching === "regex") {
			readable(() => patternOf(text, `${at}.text`));
			// As Basin SQL tests it, a text at a time (`@plovent/query`'s `lines.ts`).
			try {
				perLine(text);
			} catch (error) {
				throw invalid(
					"invalid_value",
					`\`text\` cannot be matched text by text here: ${(error as Error).message}`,
					`${at}.text`,
				);
			}
		}
		if (href && kept.href_matching === "regex") readable(() => patternOf(href, `${at}.href`));
		// PostHog puts the tag in its regular expression as it is.
		if (tag) readable(() => patternOf(`(^|;)${tag}(\\.|$|;|:)`, `${at}.tag_name`));
		if (selector) readable(() => checkSelector(selector, `${at}.selector`));
		if (step.properties) checkFilters(step.properties, `${at}.properties`, clock);
		return kept;
	});
	return {
		...(given.name !== undefined ? { name: given.name } : {}),
		...(given.description !== undefined ? { description: given.description } : {}),
		...(steps ? { steps } : {}),
		...(given.tags ? { tags: tagsOf(given.tags) } : {}),
		...(given.pinned_at !== undefined ? { pinned: given.pinned_at !== null } : {}),
	};
}

/**
 * Tags as PostHog's `tagify` keeps them: trimmed and in lower case, each
 * once, and none blank (`normalize_tag_names`). Sorted, so that an answer is
 * one order.
 */
export function tagsOf(tags: readonly string[]): string[] {
	return [...new Set(tags.map((tag) => tag.trim().toLowerCase()).filter(Boolean))].sort();
}

/** What `GET /v0/actions` may be ordered by, as PostHog's list may: then by name. */
const ORDERINGS = ["name", "created_at", "pinned_at"] as const;

/**
 * The actions a listing asks for, as PostHog's list filters them: `search`,
 * each word in the name; `tags`, any of them; `ordering`, a field, `-` first
 * for descending, then by name. Unpinned actions come after pinned ones
 * either way.
 */
export function listedActions(url: URL, actions: readonly StoredAction[]): StoredAction[] {
	const params = readParams(url, ["search", "tags", "ordering", "include_reference_count"]);
	const search = one(params, "search", 200);
	const tags = new Set(params.getAll("tags").map((tag) => tag.trim().toLowerCase()));
	const ordering = one(params, "ordering", 20);
	const field = ordering?.replace(/^-/, "");
	if (field !== undefined && !(ORDERINGS as readonly string[]).includes(field)) {
		throw invalid(
			"invalid_value",
			`\`ordering\` must be ${ORDERINGS.map((o) => `\`${o}\``).join(", ")}, each with \`-\` first for descending`,
			"ordering",
		);
	}
	const descending = ordering?.startsWith("-") ? -1 : 1;
	const byName = (a: StoredAction, b: StoredAction) =>
		a.name < b.name ? -1 : a.name > b.name ? 1 : a.id - b.id;
	const compare = (a: StoredAction, b: StoredAction): number => {
		if (field === "name") return descending * byName(a, b);
		if (field === "created_at") return descending * (a.created_at - b.created_at) || byName(a, b);
		if (field === "pinned_at") {
			if (a.pinned_at === null || b.pinned_at === null)
				return (a.pinned_at === null ? 1 : 0) - (b.pinned_at === null ? 1 : 0) || byName(a, b);
			return descending * (a.pinned_at - b.pinned_at) || byName(a, b);
		}
		return a.id - b.id;
	};
	return actions
		.filter((action) => matches(action.name, search))
		.filter((action) => tags.size === 0 || action.tags.some((tag) => tags.has(tag)))
		.sort(compare);
}

/** An action as the API answers with it: each step with its selector's regular expression. */
export function actionJson(action: StoredAction, iso: (ms: number) => string) {
	return {
		id: action.id,
		name: action.name,
		description: action.description,
		steps: action.steps.map((step) => ({
			event: step.event ?? null,
			url: step.url ?? null,
			url_matching: step.url_matching ?? null,
			tag_name: step.tag_name ?? null,
			text: step.text ?? null,
			text_matching: step.text_matching ?? null,
			href: step.href ?? null,
			href_matching: step.href_matching ?? null,
			selector: step.selector ?? null,
			selector_regex: selectorRegexOf(step.selector),
			properties: step.properties ?? null,
		})),
		tags: action.tags,
		pinned_at: action.pinned_at === null ? null : iso(action.pinned_at),
		version: action.version,
		created_at: iso(action.created_at),
		updated_at: iso(action.updated_at),
		created_by: action.created_by,
	};
}

/** PostHog's `get_selector_regex`: null for none, or one it cannot read. */
function selectorRegexOf(selector: string | null | undefined): string | null {
	if (!selector) return null;
	try {
		return selectorRegex(parseSelector(selector, false)) || null;
	} catch {
		return null;
	}
}

// ---------------------------------------------------------------------------
// Read: what a question's series, step, exclusion, entity or goal names.

/** What a question names: an event, null for any, or an action. */
export interface Named {
	event: string | null;
	/** The action, read: what its events must also match, as a filter. */
	action?: ActionSpec;
	/** Its name, for a label. */
	label?: string;
	/** The event names it can be, for `all` windows; null for any. */
	names: string[] | null;
}

/**
 * Its own filters, and its action among them: an action's events are any
 * that match it, so the query reads it as a filter on every event.
 */
export function withAction(named: Named, own: FilterNode | undefined): { filters?: FilterNode } {
	const action: FilterNode | undefined = named.action
		? { type: "action", action: named.action }
		: undefined;
	const filters = action && own ? { all: [action, own] } : (action ?? own);
	return filters ? { filters } : {};
}

/**
 * The event or action `given` names, exactly one of them. `event` may be
 * required, or null for any event, as the question's own field says.
 */
export function namedOf(
	given: { event?: string | null; action?: number },
	at: string,
	clock: Clock,
	actions: Actions | undefined,
	/** What its steps' filters are read with: the question's. */
	context: FilterContext,
): Named {
	if (given.action !== undefined) {
		if (given.event !== undefined) {
			throw invalid(
				"invalid_value",
				`\`${at}\` names an event or an action, not both`,
				`${at}.action`,
			);
		}
		return actionNamed(given.action, `${at}.action`, clock, actions, context);
	}
	if (given.event === undefined) {
		throw invalid(
			"missing_field",
			`\`${at}.event\` names the event, or \`${at}.action\` an action`,
			`${at}.event`,
		);
	}
	return { event: given.event, names: given.event === null ? null : [given.event] };
}

/** An action a question names, read: any event, the action to match, its name. */
export function actionNamed(
	id: number,
	attr: string,
	clock: Clock,
	actions: Actions | undefined,
	context: FilterContext,
): Named {
	const action = actionSpecOf(id, attr, clock, actions, context);
	return {
		event: null,
		action,
		label: actions?.get(id)?.name ?? `Action ${id}`,
		names: actionNames(action),
	};
}

/** A stored action, as the query reads it: each step's filters read on the question's clock. */
function actionSpecOf(
	id: number,
	attr: string,
	clock: Clock,
	actions: Actions | undefined,
	context: FilterContext,
): ActionSpec {
	const action = actions?.get(id);
	if (!action) throw invalid("invalid_value", `there is no action with the id ${id}`, attr);
	return {
		id,
		steps: action.steps.map((step, i) => {
			let properties;
			try {
				properties = readFilters(
					(step.properties ?? undefined) as v.InferOutput<typeof Filters> | undefined,
					`steps[${i}].properties`,
					clock,
					context,
				);
			} catch (error) {
				// Said of the question's field, naming where in the action.
				if (!(error instanceof ApiError)) throw error;
				throw invalid(
					error.body.code,
					`action ${id}'s \`${error.body.attr ?? `steps[${i}]`}\`: ${error.body.detail}`,
					attr,
				);
			}
			const { properties: _, ...rest } = step;
			return { ...(rest as ActionStep), ...(properties ? { properties } : {}) };
		}),
	};
}
