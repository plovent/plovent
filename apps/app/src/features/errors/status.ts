/** An issue's statuses, as the list filters them and a badge names them. */
export const STATUSES = [
	{ value: "active", label: "Active" },
	{ value: "resolved", label: "Resolved" },
	{ value: "suppressed", label: "Suppressed" },
] as const;

export type IssueStatus = (typeof STATUSES)[number]["value"];

/** How the list is ordered, the first unless another is picked, each its greatest or latest first. */
export const ORDERS = [
	{ value: "last_seen", label: "Last seen" },
	{ value: "first_seen", label: "Newest" },
	{ value: "occurrences", label: "Most occurrences" },
	{ value: "users", label: "Most people" },
] as const;

export type IssueOrder = (typeof ORDERS)[number]["value"];

/** An issue's severities, the worst first, each with its badge's colour. */
export const SEVERITIES = [
	{ value: "critical", label: "Critical", badge: "error" },
	{ value: "high", label: "High", badge: "error" },
	{ value: "medium", label: "Medium", badge: "warning" },
	{ value: "low", label: "Low", badge: "secondary" },
] as const;

export type Severity = (typeof SEVERITIES)[number]["value"];
