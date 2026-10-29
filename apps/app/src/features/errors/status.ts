/** An issue's statuses, as the list filters them and a badge names them. */
export const STATUSES = [
	{ value: "active", label: "Active" },
	{ value: "resolved", label: "Resolved" },
	{ value: "suppressed", label: "Suppressed" },
] as const;

export type IssueStatus = (typeof STATUSES)[number]["value"];
