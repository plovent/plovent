/**
 * What a source declares about itself, as PostHog's sources do
 * (`products/warehouse_sources/backend/facade/source_config.py` and
 * `temporal/data_imports/sources/common/base.py`, at `6e7cc9f`, MIT): the
 * fields of its form, each classified secret or not, which strips it from
 * every answer; and the error text its syncs can fail with that retrying
 * won't fix.
 *
 * PostHog's form has more field kinds (switch groups, account pickers, file
 * uploads, SSH tunnels); these are the ones plovent's sources use.
 */

/** A text input; `secret` must be decided for every one (`SourceFieldInputConfig`). */
export interface SourceInputField {
	type: "text" | "email" | "search" | "url" | "password" | "time" | "number" | "textarea";
	name: string;
	label: string;
	required: boolean;
	placeholder: string;
	caption?: string;
	secret: boolean;
}

/** A choice whose options may bring fields of their own (`SourceFieldSelectConfig`). */
export interface SourceSelectField {
	type: "select";
	name: string;
	label: string;
	required: boolean;
	defaultValue: string;
	caption?: string;
	options: { label: string; value: string; fields?: SourceField[] }[];
}

/** A connected OAuth integration's id (`SourceFieldOauthConfig`). */
export interface SourceOauthField {
	type: "oauth";
	name: string;
	label: string;
	required: boolean;
	kind: string;
}

export type SourceField = SourceInputField | SourceSelectField | SourceOauthField;

/** Every secret field's name, in a select's options too. */
export function secretFieldNames(fields: readonly SourceField[]): string[] {
	return fields.flatMap((field) => {
		if (field.type === "select")
			return field.options.flatMap((option) => secretFieldNames(option.fields ?? []));
		return field.type !== "oauth" && field.secret ? [field.name] : [];
	});
}

/**
 * Whether an error's text holds any of the patterns, ignoring case
 * (`error_message_matches`): vendors don't keep to one casing.
 */
export function errorMessageMatches(error: string, patterns: Iterable<string>): boolean {
	const lower = error.toLowerCase();
	for (const pattern of patterns) if (lower.includes(pattern.toLowerCase())) return true;
	return false;
}

/**
 * The first pattern of an ordered error map the error matches, with its
 * message for the customer, null meaning the error's own text; or null when
 * none does. Line breaks and tabs are spaces first, as PostHog matches a
 * failed job's error. PostHog puts its errors common to all sources
 * (`Any_Source_Errors`) ahead of a source's own.
 */
export function matchSourceError(
	error: string,
	errors: Readonly<Record<string, string | null>>,
): { pattern: string; message: string | null } | null {
	const normalized = error.replace(/[\n\r\t]/g, " ");
	for (const [pattern, message] of Object.entries(errors)) {
		if (errorMessageMatches(normalized, [pattern])) return { pattern, message };
	}
	return null;
}
