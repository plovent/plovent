import type { ProductName, ProductRow } from "../../lib/api.ts";

export const catalog = {
	surveys: ["Surveys", "Draft an open-ended question and review existing surveys.", "surveys"],
	early_access_features: [
		"Early access",
		"Collect feature concepts and track their release stages.",
		"early_access_features",
	],
	revenue_analytics: [
		"Revenue analytics",
		"People grouped by revenue over the last 30 days, in the project currency. Showing up to 100 distinct amounts.",
		"revenue",
	],
	warehouse: [
		"Data warehouse",
		"Review connected Stripe sources and their sync status.",
		"external_data_sources",
	],
	data_modeling: ["Data modeling", "Save SQL views for reuse in other queries.", "views"],
	endpoints: ["Endpoints", "Save a query by name and run it on demand.", "endpoints"],
	batch_exports: [
		"Batch exports",
		"Check schedules and recent runs, or pause an export.",
		"batch_exports",
	],
	ai_observability: [
		"AI observability",
		"Inspect traces captured in the last seven days.",
		"traces",
	],
	prompts: ["Prompts", "Publish prompts for your applications to fetch by name.", "prompts"],
	evaluations: ["Evaluations", "Draft a boolean Hog rule to assess AI generations.", "evaluations"],
	notebooks: ["Notebooks", "Write and revisit Markdown notes about the project.", "notebooks"],
	subscriptions: [
		"Subscriptions",
		"Schedule daily insight delivery to the project’s configured destinations.",
		"subscriptions",
	],
} as const satisfies Record<ProductName, readonly [string, string, string]>;
export const productNames = Object.keys(catalog) as ProductName[];
function displayValue(value: unknown): string {
	return typeof value === "string" || typeof value === "number" ? String(value) : "—";
}
export function summary(product: ProductName, row: ProductRow): [string, string] {
	const name = displayValue(row.name ?? row.title ?? row.short_id ?? row.id ?? "Untitled");
	switch (product) {
		case "surveys":
			return [name, row.end_date ? "Ended" : row.start_date ? "Started" : "Draft"];
		case "early_access_features":
			return [name, displayValue(row.stage)];
		case "revenue_analytics":
			return [
				row.amount == null ? "No recorded revenue" : displayValue(row.amount),
				displayValue(row.people) + (Number(row.people) === 1 ? " person" : " people"),
			];
		case "warehouse":
			return [
				displayValue(row.prefix || row.source_type),
				displayValue(row.status ?? row.last_synced_at ?? "No sync yet"),
			];
		case "batch_exports":
			return [name, (row.paused ? "Paused" : "Active") + " · " + displayValue(row.interval)];
		case "subscriptions":
			return [
				displayValue(row.title || "Subscription " + displayValue(row.id)),
				row.enabled === false ? "Paused" : displayValue(row.next_delivery_date ?? row.frequency),
			];
		case "ai_observability":
			return [name, displayValue(row.created_at)];
		case "evaluations":
			return [name, row.enabled ? "Enabled" : "Disabled"];
		case "prompts":
			return [name, "Version " + displayValue(row.version ?? row.latest_version ?? 1)];
		case "notebooks":
			return [name, displayValue(row.last_modified_at)];
		default:
			return [name, displayValue(row.updated_at ?? row.created_at ?? "")];
	}
}
