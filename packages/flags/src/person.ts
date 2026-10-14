/**
 * A person's properties as flags see them: the stored ones, with the
 * request's over them key by key, and two backfills PostHog's service makes
 * (`get_person_properties` in `rust/feature-flags/src/flags/flag_matching.rs`,
 * and `flag_matching_utils.rs`).
 */

/**
 * Each property ingestion copies to an `$initial_` one, and that one's name:
 * `INITIAL_PROPERTY_MAP` in `flag_matching_utils.rs`, `oppref` from
 * PostHog#103854 (2026-10-01).
 */
const INITIAL: Readonly<Record<string, string>> = Object.freeze(
	Object.assign(Object.create(null) as Record<string, string>, {
		$app_build: "$initial_app_build",
		$app_name: "$initial_app_name",
		$app_namespace: "$initial_app_namespace",
		$app_version: "$initial_app_version",
		$browser: "$initial_browser",
		$browser_version: "$initial_browser_version",
		$device_type: "$initial_device_type",
		$current_url: "$initial_current_url",
		$pathname: "$initial_pathname",
		$os: "$initial_os",
		$os_version: "$initial_os_version",
		$referring_domain: "$initial_referring_domain",
		$referrer: "$initial_referrer",
		$screen_height: "$initial_screen_height",
		$screen_width: "$initial_screen_width",
		$viewport_height: "$initial_viewport_height",
		$viewport_width: "$initial_viewport_width",
		$raw_user_agent: "$initial_raw_user_agent",
		utm_source: "$initial_utm_source",
		utm_medium: "$initial_utm_medium",
		utm_campaign: "$initial_utm_campaign",
		utm_content: "$initial_utm_content",
		utm_term: "$initial_utm_term",
		gclid: "$initial_gclid",
		gad_source: "$initial_gad_source",
		gclsrc: "$initial_gclsrc",
		dclid: "$initial_dclid",
		gbraid: "$initial_gbraid",
		wbraid: "$initial_wbraid",
		fbclid: "$initial_fbclid",
		msclkid: "$initial_msclkid",
		twclid: "$initial_twclid",
		li_fat_id: "$initial_li_fat_id",
		mc_cid: "$initial_mc_cid",
		igshid: "$initial_igshid",
		ttclid: "$initial_ttclid",
		rdt_cid: "$initial_rdt_cid",
		epik: "$initial_epik",
		qclid: "$initial_qclid",
		sccid: "$initial_sccid",
		oppref: "$initial_oppref",
		irclid: "$initial_irclid",
		_kx: "$initial__kx",
	}),
);

/**
 * The stored properties (null when none were read), the overrides over them,
 * then:
 * - `$os` and `$os_name` fill in for each other;
 * - a missing `$initial_*` takes its current counterpart, covering the time
 *   before ingestion writes it.
 */
export function mergePersonProperties(
	stored: Readonly<Record<string, unknown>> | null,
	overrides: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
	const merged: Record<string, unknown> = Object.assign(
		Object.create(null),
		stored ?? {},
		overrides,
	);
	const os = Object.hasOwn(merged, "$os");
	const osName = Object.hasOwn(merged, "$os_name");
	if (os && !osName) merged.$os_name = merged.$os;
	if (osName && !os) merged.$os = merged.$os_name;
	for (const [key, initial] of Object.entries(INITIAL)) {
		if (Object.hasOwn(merged, key) && !Object.hasOwn(merged, initial))
			merged[initial] = merged[key];
	}
	return merged;
}
