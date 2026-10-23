/**
 * A source's table prefix, as PostHog checks it
 * (`products/warehouse_sources/backend/models/util.py`, `validate_source_prefix`,
 * and `presentation/views/external_data_source/source_setup.py`,
 * `prefix_required` and `prefix_exists`, at `6e7cc9f`, MIT). Tables are
 * named `{prefix}{source type}_{table}`, so two sources of one type need
 * different prefixes, and at most one of them none.
 *
 * Creating a source checks the prefix's form, then its clash with the
 * team's sources; `POST source_prefix/` checks only the clash. PostHog's
 * create answers a malformed prefix as DRF's bare list (`["Prefix …"]`) and
 * a clash as `{"message": …}`. Its reserved `managed_warehouse` name is
 * left out: Plovent has no such source to keep it for.
 */

export const PREFIX_ONLY_UNDERSCORES = "Prefix cannot consist of only underscores";

export const PREFIX_INVALID =
	"Prefix must contain only letters, numbers, and underscores, and start with a letter or underscore";

export const PREFIX_REQUIRED =
	"You already have a source of this type. Add a table prefix so this connection's tables don't clash with your existing source.";

export function prefixTaken(prefix: string): string {
	return `Another source of this type already uses the prefix '${prefix}'. Choose a different prefix so this connection's tables don't clash.`;
}

/**
 * What is wrong with a prefix's form, or null: none at all is fine, and
 * underscores at either end are ignored, as a table's dotted key drops them.
 */
export function validateSourcePrefix(prefix: string | null | undefined): string | null {
	if (!prefix) return null;
	const cleaned = prefix.replace(/^_+|_+$/g, "");
	if (cleaned === "") return PREFIX_ONLY_UNDERSCORES;
	if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(cleaned)) return PREFIX_INVALID;
	return null;
}

export interface ExistingSource {
	sourceType: string;
	prefix: string | null;
	/** Soft-deleted sources free their prefix. */
	deleted?: boolean;
}

/**
 * How a new source's prefix would clash with the team's sources of its
 * type, or null: no prefix while another has none, or a prefix another
 * already has, compared exactly.
 */
export function sourcePrefixClash(
	existing: readonly ExistingSource[],
	sourceType: string,
	prefix: string | null | undefined,
): string | null {
	const live = existing.filter((source) => !source.deleted && source.sourceType === sourceType);
	if (!prefix) return live.some((source) => !source.prefix) ? PREFIX_REQUIRED : null;
	return live.some((source) => source.prefix === prefix) ? prefixTaken(prefix) : null;
}
