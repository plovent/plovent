/**
 * Graduating a flag (API.md §5.54, the internal plan's B8): what its
 * routes take and answer, for the OpenAPI document. A code-reference
 * manifest is checked by `@plovent/flags`' `readManifest`, strictly; this
 * describes it.
 */

import * as v from "valibot";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const Json = v.record(v.string(), v.unknown());

const Release = v.nullable(
	v.object({ name: v.string(), version: v.string(), commit: v.optional(v.string()) }),
);

const Reference = v.object({
	key: describe(v.string(), "The flag's key; a `defineSlot`'s, the slot's"),
	kind: v.picklist(["useVariant", "getVariant", "Experiment", "variant", "defineSlot"]),
	file: describe(v.string(), "The module, from the Vite root"),
	line: describe(v.number(), "Its line, from 1"),
});

export const CodeReferenceManifest = describe(
	v.object({
		format: v.literal(1),
		build_id: v.string(),
		release: Release,
		site: v.optional(
			describe(
				v.nullable(v.string()),
				"The site the build is of, the Vite root's package name unless told: builds are compared within one site",
			),
		),
		environment: v.optional(
			describe(
				v.nullable(v.string()),
				"`production` alone counts toward a graduation and is kept; another (`preview`, `development`, `storybook`) is compared with its site's latest production build and not kept",
			),
		),
		complete: v.optional(
			describe(v.boolean(), "Whether every read of a flag was named; absent is false"),
		),
		unresolved: v.optional(
			describe(
				v.number(),
				"Reads the build could not name (a key not a literal, a module it could not parse or read): no flag is extinct while a site's latest has one",
			),
		),
		references: describe(v.array(Reference), "5,000 at most"),
	}),
	"`plovent/code-references.json`: every flag key the site's source reads where it reads one, literal by the `literal-flag-key` lint, as `@plovent/vite` finds it at a production build",
);

const ManifestSummary = v.object({
	id: v.optional(v.number()),
	uploaded_at: v.optional(v.string()),
	build_id: v.optional(v.string()),
	release: Release,
	site: v.optional(v.string()),
	environment: v.optional(v.nullable(v.string())),
	complete: v.optional(v.boolean()),
	unresolved: v.optional(v.number()),
	references: v.optional(v.number()),
	flags: v.optional(v.number()),
});

export const CodeReferencesUploaded = v.object({
	kept: describe(
		v.boolean(),
		"Kept as its site's latest: a production build's alone, as only those count toward a graduation",
	),
	detail: v.optional(v.string()),
	manifest: ManifestSummary,
	compared_with: describe(
		v.nullable(ManifestSummary),
		"Its site's latest production build before it, which `extinct` is read against",
	),
	extinct: describe(
		v.array(v.string()),
		"Flags its site's latest production build read by key and this one does not: their removal deployed where this is a production build",
	),
});

const Extinct = v.nullable(
	describe(
		v.object({ last_seen: ManifestSummary, gone: ManifestSummary }),
		"Read by key in an earlier production build of a site and in no site's latest: that site's last that read it, and its first without",
	),
);

const SiteReference = v.object({ ...Reference.entries, site: v.string() });

const Incomplete = describe(
	v.array(v.object({ site: v.string(), manifest: ManifestSummary, unresolved: v.number() })),
	"Each site whose latest production build could not name every read: no flag is extinct meanwhile",
);

export const CodeReferences = v.object({
	manifest: v.nullable(ManifestSummary),
	incomplete: Incomplete,
	flags: v.array(
		v.object({ key: v.string(), references: v.array(SiteReference), extinct: Extinct }),
	),
});

const Check = v.object({
	id: v.picklist(["one_answer", "soak", "guardrails", "dependents", "pending_changes", "holdout"]),
	status: v.picklist(["pass", "warn", "fail"]),
	detail: v.string(),
});

const Observed = v.object({
	how: v.picklist(["extinct", "deployed", "override"]),
	at: v.string(),
	detail: v.string(),
});

export const FlagGraduation = describe(
	v.object({
		key: v.string(),
		flag_id: v.number(),
		value: v.unknown(),
		variant: v.nullable(v.string()),
		experiment_id: v.nullable(v.number()),
		graduated_at: v.string(),
		graduated_by: v.string(),
		observed: Observed,
		archive_after: describe(
			v.string(),
			"From when it may be archived, where no client asked for it in the 30 days before",
		),
		archived_at: v.nullable(v.string()),
		archived_by: v.nullable(v.string()),
		activity_id: v.optional(v.nullable(v.number())),
	}),
	"A flag marked graduated: what it answers stale clients until archived, and how the deploy without it was seen",
);

export const GraduationPlan = describe(
	v.object({
		key: v.string(),
		version: v.number(),
		value: describe(v.unknown(), "What it gives everyone; null where it gives several"),
		variant: v.nullable(v.string()),
		props: describe(
			v.nullable(Json),
			"A slot experiment's winner's props: what its `Default` renders with once graduated",
		),
		eligible: v.boolean(),
		checks: v.array(Check),
		soak_ends_at: v.string(),
		experiment: v.nullable(Json),
		code_references: v.object({
			manifest: v.nullable(ManifestSummary),
			references: v.array(SiteReference),
			extinct: Extinct,
			incomplete: Incomplete,
		}),
		observed: v.nullable(Observed),
		unseen: describe(v.nullable(v.string()), "Why no deploy without it is seen yet"),
		holdout: describe(
			v.object({
				status: v.picklist(["none", "released", "held"]),
				round: v.optional(v.number()),
				until: v.optional(v.string()),
				size: v.optional(v.number()),
				control: v.optional(v.string()),
				experiment_id: v.optional(v.number()),
			}),
			"The global holdout (§5.55): `none` where the project runs none; `released` where it holds nothing of this flag; `held` where its experiment shipped in the round running now, so the round's held people are shown `control` until `until`, when the round ends: the flag keeps that path, and does not graduate, until then",
		),
		evidence: describe(
			Json,
			"Its verdict's lift and interval, guardrails, and its calls these 7 days, each `{error}` where it could not be read (`query:read`)",
		),
		assets: describe(
			v.array(
				v.object({
					id: v.string(),
					w: v.nullable(v.number()),
					h: v.nullable(v.number()),
					alt: v.nullable(v.string()),
					url: describe(v.string(), "Where the deployment serves it, with the project's token"),
				}),
			),
			"A slot winner's images, each to copy into the repository with its alt text",
		),
		brief: describe(v.array(v.string()), "What to do, in order"),
		pull_request: v.object({ title: v.string(), body: v.string() }),
		graduation: v.nullable(FlagGraduation),
	}),
	"Whether a flag may graduate, and how: its winning value, each check, its code references and the pull request's body",
);

export const GraduationRequest = v.strictObject({
	action: describe(
		v.picklist(["mark", "archive"]),
		"`mark` it graduated, once a deploy without it is seen; `archive` it, turned off and kept, once no client asked for it in 30 days",
	),
	override: v.optional(
		describe(
			v.boolean(),
			"A person's: mark it though no deploy without it is seen, or archive it inside its grace; refused to a limited credential",
		),
	),
	reason: v.optional(v.pipe(v.string(), v.maxLength(500))),
});

const Stale = v.object({
	key: v.string(),
	value: v.unknown(),
	why: v.picklist(["off", "rolled_out", "default"]),
	updated_at: v.string(),
	unchanged_days: v.number(),
	code_references: describe(
		v.nullable(v.number()),
		"Places each site's latest production build reads it; null before any sent its references",
	),
	graduated: v.boolean(),
});

export const StaleFlags = v.object({
	stale_days: v.number(),
	stale: v.array(Stale),
	held: describe(
		v.array(
			v.object({
				key: v.string(),
				why: v.picklist([
					"dependents",
					"pending_changes",
					"changed_recently",
					"experiment",
					"global_holdout",
				]),
				detail: v.string(),
			}),
		),
		"One answer, but not to clean up yet",
	),
	manifest: v.nullable(ManifestSummary),
});

export const COMPONENTS = {
	CodeReferenceManifest,
	CodeReferencesUploaded,
	CodeReferences,
	GraduationPlan,
	FlagGraduation,
	GraduationRequest,
	StaleFlags,
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	query: (name: string, description: string, schema?: Record<string, unknown>) => Doc;
	key: Doc;
}

type GraduationOperation = Extract<
	OperationId,
	"flagGraduation" | "graduateFlag" | "staleFlags" | "codeReferences" | "uploadCodeReferences"
>;

/** What each of graduation's operations does, takes and answers. */
export function graduationDocs(h: DocHelpers): Record<GraduationOperation, Doc> {
	const { answer, body, failures, query, key } = h;
	return {
		flagGraduation: {
			summary:
				"Whether a flag may graduate (§5.54): its one value, each check (one answer, its ship's 7-day soak over with no guardrail breached, no dependent flags, no change waiting on a person, holdouts), where the deployed build reads it, whether a deploy without it is seen, the evidence, a brief, and the pull request's body",
			parameters: [key],
			responses: {
				"200": answer("The plan", "GraduationPlan"),
				...failures(400, 401, 403, 404, 429),
			},
		},
		graduateFlag: {
			summary:
				"`mark` a flag graduated once a deploy without it is seen (its references extinct in a site's production builds, or a production build after its soak), its value served to stale clients; or `archive` it, turned off and kept, never deleted, once 30 days passed, no client asked for it, no flag reads it, it still gives one answer and no production build reads it. A limited credential's is judged by the agent policy as a disable is; `override` is a person's",
			parameters: [key],
			requestBody: { required: true, ...body("GraduationRequest") },
			responses: {
				"200": answer("Its graduation", "FlagGraduation"),
				...failures(400, 401, 403, 404, 409, 429),
			},
		},
		staleFlags: {
			summary:
				"Flags giving one answer, unchanged for 30 days (§5.54): each with its value and how many places the latest build reads it; those held back (dependents, a pending change, a live experiment or soak, a recent change) apart",
			responses: { "200": answer("Stale flags", "StaleFlags"), ...failures(401, 403, 429) },
		},
		codeReferences: {
			summary:
				"Where each site's latest production build reads each flag (§5.54), and flags an earlier production build of a site read that no site's latest does (`extinct`)",
			parameters: [query("flag", "One flag's key")],
			responses: {
				"200": answer("Code references", "CodeReferences"),
				...failures(401, 403, 429),
			},
		},
		uploadCodeReferences: {
			summary:
				"A build's code-reference manifest (§5.54), as `@plovent/vite` sends it with each build: checked strictly; a production build's kept as its site's latest, the last 20 kept, another's compared with its site's latest production build and not kept",
			requestBody: { required: true, ...body("CodeReferenceManifest") },
			responses: {
				"200": answer("Kept", "CodeReferencesUploaded"),
				...failures(400, 401, 403, 404, 413, 429),
			},
		},
	};
}
