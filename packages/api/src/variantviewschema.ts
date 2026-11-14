/**
 * A saved experiment's variants as their visitors saw them (API.md §5.18):
 * its two routes' answers and docs. The questions themselves, and their
 * answers, are `schema.ts`'s `ExperimentReplays` and `ExperimentHeatmap`.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";
import { ExperimentHeatmapAnswer, ExperimentReplaysAnswer } from "./schema.ts";

const experiment = v.object({ id: v.number() });

export const SavedExperimentReplays = v.object({ experiment, answer: ExperimentReplaysAnswer });
export const SavedExperimentHeatmap = v.object({ experiment, answer: ExperimentHeatmapAnswer });

/** The components `openapi.ts` lists, by name. */
export const COMPONENTS = { SavedExperimentReplays, SavedExperimentHeatmap };

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	query: (name: string, description: string, schema?: Record<string, unknown>) => Doc;
	id: Doc;
}

type VariantOperation = Extract<OperationId, "experimentReplays" | "experimentHeatmap">;

/** What each route does, takes and answers. */
export function variantViewDocs(h: DocHelpers): Record<VariantOperation, Doc> {
	const { answer, failures, query, id } = h;
	const variant = query("variant", "The variant, by its key: required");
	const run = [
		query("refresh", "Asked again", { type: "boolean" }),
		query("dry_run", "Priced, nothing read", { type: "boolean" }),
	];
	return {
		experimentReplays: {
			summary:
				"A variant's recordings, newest first, as its results read who is in it: each session of its exposed from their first exposure, said converted by its first primary metric, and whether it held an error or a rage click. An `experiment_replays` question of its run so far. Needs `session_recording:read`",
			parameters: [
				id,
				variant,
				query("filter", "`converted`, `not_converted`, `error` or `rageclick`"),
				query("limit", "1 to 100, 20 unless said", { type: "integer", minimum: 1, maximum: 100 }),
				...run,
			],
			responses: {
				"200": answer("Its recordings", "SavedExperimentReplays"),
				...failures(400, 401, 403, 404, 409),
			},
		},
		experimentHeatmap: {
			summary:
				"A variant's heatmap of its run so far: each place's points of its own sessions in its own arm, counted and per 1,000 of its exposed sessions, and a recording of it to lay them over. An `experiment_heatmap` question. Needs `heatmap:read`",
			parameters: [
				id,
				variant,
				query("url_exact", "The page, trailing slashes aside"),
				query("url_pattern", "A regular expression the page must match whole"),
				query("type", "`click`, the default, `rageclick`, `deadclick` or `mousemove`"),
				query("viewport_width_min", "In pixels", { type: "integer", minimum: 0 }),
				query("viewport_width_max", "In pixels", { type: "integer", minimum: 0 }),
				query("limit", "Places, hottest first: 500 unless said", { type: "integer", minimum: 1 }),
				...run,
			],
			responses: {
				"200": answer("Its heatmap", "SavedExperimentHeatmap"),
				...failures(400, 401, 403, 404, 409),
			},
		},
	};
}
