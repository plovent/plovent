/**
 * Properties past 2,000 bytes, Basin SQL's cap on JSON functions until
 * 2026-12-05 (`json.ts`; 16 MiB since, and the reads past a cap are tested at
 * 2,000 still), shaped like the real ones that crossed it:
 *
 * - **An `$exception`** as ingest stores one after error tracking, its keys and
 *   sizes those of the test deployment's 515 on 2026-10-15, every one of which
 *   was over the cap, up to 3,478 bytes: `$exception_list` nesting seven deep,
 *   then the release, the fingerprint and its record, and the issue. Its
 *   values are made up.
 * - **A posthog-js `$pageview`**, as its SDK sends one with flags, replay and
 *   a person: about eighty keys, an object or two, the event's own last.
 *
 * And `pastTheCap`, which makes any event's properties cross the cap without
 * changing what a question reads of them, so a question's answers over big
 * documents can be held to its answers over small ones.
 */

import { storedJson } from "@plovent/schema";
import type { Made, MadeGroup } from "./made.fixture.ts";

/** The frames an exception's stack holds, as error tracking resolves them. */
function frames(count: number): Array<Record<string, unknown>> {
	return Array.from({ length: count }, (_, i) => ({
		raw_id: `${"9f3c".repeat(32)}/${i}`,
		mangled_name: "?",
		line: 23 + i,
		column: 14,
		source: `../../../src/lib/feature-${i}.ts`,
		in_app: true,
		resolved_name: i === 0 ? "<anonymous>" : `handler${i}`,
		lang: "javascript",
		resolved: true,
		synthetic: false,
		suspicious: false,
		junk_drawer: {
			raw_frame: {
				lineno: 3,
				colno: 26_810 + i,
				filename: `https://example.com/_assets/chunk-${i}.js`,
				function: "?",
				chunk_id: "3d68e107-2c29-57dc-9227-52da388c629e",
				in_app: true,
				synthetic: false,
			},
		},
	}));
}

/**
 * An `$exception`'s properties, in the order ingest stored them before it put
 * nested members last: the exception list in the middle, the fingerprint and
 * the issue after it.
 */
export function exceptionProperties(
	fingerprint: string,
	issue: string,
	type = "Error",
	message = "rollback drill: the broken variant",
): Record<string, unknown> {
	return {
		$os_version: "10.15.7",
		$timezone: "America/Toronto",
		$timezone_offset: 240,
		$raw_user_agent:
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36",
		$browser_version: 154,
		$browser_language: "en-US",
		$browser_language_prefix: "en",
		$screen_height: 720,
		$screen_width: 1280,
		$viewport_height: 720,
		$viewport_width: 1280,
		$session_entry_referrer: "$direct",
		$session_entry_referring_domain: "$direct",
		$session_entry_url: "https://example.com/?drill=1&from=exception-fixture",
		$session_entry_host: "example.com",
		$session_entry_pathname: "/",
		$pageview_id: "275e9510-edb8-48a5-9256-445ca5ebe941",
		$active_feature_flags: ["rollback-drill"],
		$feature_flag_request_id: "c252f2a9-f735-4b4e-9494-155ca24ab8ab",
		"$feature/rollback-drill": true,
		$sdk_debug_replay_event_trigger_status: "trigger_disabled",
		$sdk_debug_replay_url_trigger_status: "trigger_disabled",
		$sdk_debug_replay_linked_flag_trigger_status: "trigger_disabled",
		$session_recording_start_reason: "recording_initialized",
		$recording_status: "active",
		$sdk_debug_replay_internal_buffer_length: 9,
		$sdk_debug_replay_flushed_size: 0,
		$sdk_debug_replay_rrweb_error: false,
		$exception_level: "error",
		$release_id: "01a13dde-9544-76bb-98cd-358c6577f7b0",
		$cf_ray: "a4ae8041ea51f2b5",
		$anonymous_id: "83238c63-7dc0-4d1f-8fc3-930020309cad",
		$device_id: "83238c63-7dc0-4d1f-8fc3-930020309cad",
		$app_namespace: "plovent",
		$app_version: "3637cb8eaa51befb2399ed95fc5635d40e744702",
		$exception_list: [
			{
				id: "01a13f55-752a-7176-9238-a9cbde61269e",
				type,
				value: message,
				mechanism: { handled: false, type: "generic", synthetic: false, exception_id: 0 },
				stacktrace: { type: "resolved", frames: frames(1) },
			},
		],
		$exception_sources: ["../../../src/lib/rollback-drill.ts"],
		$exception_types: [type],
		$exception_values: [message],
		$exception_functions: ["<anonymous>"],
		$exception_handled: false,
		$exception_release: {
			id: "01a13dde-9544-76bb-98cd-358c6577f7b0",
			version: "3637cb8eaa51befb2399ed95fc5635d40e744702",
			project: "plovent",
			timestamp: "2026-10-15T04:42:39.812Z",
			metadata: {
				git: {
					repo_name: "plovent",
					branch: "main",
					commit_id: "3637cb8eaa51befb2399ed95fc5635d40e744702",
				},
			},
		},
		$exception_fingerprint: fingerprint,
		$exception_fingerprint_version: "v2",
		$exception_fingerprint_record: [
			{ type: "exception", id: "01a13f55-752a-7176-9238-a9cbde61269e", pieces: ["Exception Type"] },
			{
				type: "frame",
				raw_id: `${"62cf".repeat(32)}/0`,
				pieces: ["Source file name", "Resolved function name"],
			},
		],
		$exception_issue_id: issue,
	};
}

/**
 * A posthog-js `$pageview`'s properties as its SDK sends one with flags,
 * replay and an identified person: the SDK's own first, the page's custom
 * properties last, as `calculateEventProperties` assembles them.
 */
export function pageviewProperties(custom: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		$os: "Mac OS X",
		$os_version: "10.15.7",
		$browser: "Chrome",
		$device_type: "Desktop",
		$timezone: "Europe/Berlin",
		$timezone_offset: -120,
		$current_url: "https://shop.example.com/products/rain-jacket?utm_source=newsletter&ref=hero",
		$host: "shop.example.com",
		$pathname: "/products/rain-jacket",
		$raw_user_agent:
			"Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/154.0.0.0 Safari/537.36",
		$browser_version: 154,
		$browser_language: "de-DE",
		$browser_language_prefix: "de",
		$screen_height: 1117,
		$screen_width: 1728,
		$viewport_height: 959,
		$viewport_width: 1728,
		$lib: "web",
		$lib_version: "1.435.6",
		$insert_id: "xk3p0b7q2m9w4z1d",
		$time: 1_760_605_242.817,
		distinct_id: "019a1f2b-7c3d-7e4f-8a5b-6c7d8e9f0a1b",
		$device_id: "019a1f2b-7c3d-7e4f-8a5b-6c7d8e9f0a1b",
		$initial_person_info: {
			r: "https://www.google.com/",
			u: "https://shop.example.com/?utm_source=newsletter",
		},
		$console_log_recording_enabled_server_side: true,
		$session_recording_network_payload_capture: { recordHeaders: false, recordBody: false },
		$configured_session_timeout_ms: 1_800_000,
		$replay_sample_rate: "1.00",
		$replay_minimum_duration: 2000,
		$session_recording_start_reason: "sampling_overridden",
		$sdk_debug_replay_internal_buffer_length: 3,
		$sdk_debug_replay_internal_buffer_size: 18_324,
		$sdk_debug_retry_queue_size: 0,
		$active_feature_flags: ["new-checkout", "rain-banner", "beta-search"],
		"$feature/new-checkout": "test",
		"$feature/rain-banner": true,
		"$feature/beta-search": false,
		$feature_flag_payloads: { "new-checkout": { headline: "Ready for the rain?" } },
		$session_id: "019a1f2b-8d4e-7f5a-9b6c-7d8e9f0a1b2c",
		$window_id: "019a1f2b-8d4e-7f5a-9b6c-8e9f0a1b2c3d",
		$pageview_id: "019a1f2b-8d4f-7a6b-8c7d-9e0f1a2b3c4d",
		$is_identified: true,
		$process_person_profile: true,
		$recording_status: "active",
		$web_vitals_enabled_server_side: true,
		$web_vitals_allowed_metrics: ["LCP", "CLS", "FCP", "INP"],
		$dead_clicks_enabled_server_side: true,
		$autocapture_disabled_server_side: false,
		$exception_capture_enabled_server_side: true,
		$referrer: "https://www.google.com/",
		$referring_domain: "www.google.com",
		$session_entry_referrer: "https://www.google.com/",
		$session_entry_referring_domain: "www.google.com",
		$session_entry_url: "https://shop.example.com/?utm_source=newsletter",
		$session_entry_host: "shop.example.com",
		$session_entry_pathname: "/",
		$session_entry_utm_source: "newsletter",
		utm_source: "newsletter",
		$prev_pageview_pathname: "/",
		$prev_pageview_duration: 41.2,
		$prev_pageview_last_scroll: 1832,
		$prev_pageview_last_scroll_percentage: 0.74,
		$prev_pageview_max_scroll: 2104,
		$prev_pageview_max_scroll_percentage: 0.85,
		$prev_pageview_last_content: 2793,
		$prev_pageview_last_content_percentage: 0.81,
		$lib_rate_limit_remaining_tokens: 99,
		$sdk_debug_extensions_init_method: "deferred",
		$sdk_debug_extensions_init_time_ms: 12,
		$config_defaults: "2025-05-24",
		title: "Rain jacket — Example Shop",
		$set_once: {
			$initial_referrer: "https://www.google.com/",
			$initial_referring_domain: "www.google.com",
			$initial_current_url: "https://shop.example.com/?utm_source=newsletter",
			$initial_pathname: "/",
			$initial_utm_source: "newsletter",
		},
		$set: { $browser: "Chrome", $os: "Mac OS X", email: "nested@example.com" },
		...custom,
	};
}

/**
 * A nested member as big as a real exception list, seven deep: put first, it
 * is what a pattern has to step over to reach anything after it.
 */
const NESTED = {
	$exception_list: [
		{
			type: "TypeError",
			value: "padding: a member nested seven deep, as an exception's stack is",
			mechanism: { handled: true, type: "generic", synthetic: false },
			stacktrace: { type: "resolved", frames: frames(2) },
		},
	],
};

/** Scalars as posthog-js sends them on every event, about 1,100 bytes of them. */
const SCALARS: Record<string, unknown> = Object.fromEntries(
	Array.from({ length: 24 }, (_, i) => [
		`$sdk_debug_padding_${String(i).padStart(2, "0")}`,
		i % 3 === 0 ? i * 1.5 : i % 3 === 1 ? i % 2 === 0 : `padding value ${i} ${"x".repeat(12)}`,
	]),
);

/**
 * `properties` made bigger than the cap, every key in it kept as it was: a
 * nested member and scalars added. `nested first`, as ingest stored them
 * before it put nested members last, so every key read is behind a member
 * nested seven deep; `stored`, as ingest stores them now (`storedJson`).
 * Neither adds a key a question reads, or a value it could find.
 */
export function pastTheCap(
	properties: Record<string, unknown>,
	order: "nested first" | "stored",
): Record<string, unknown> {
	const big = { ...NESTED, ...properties, ...SCALARS };
	return order === "stored" ? (JSON.parse(storedJson(big)) as Record<string, unknown>) : big;
}

/** Events whose properties and person properties are each past the cap (`pastTheCap`). */
export function inflated(events: readonly Made[], order: "nested first" | "stored"): Made[] {
	return events.map((event) => ({
		...event,
		properties: pastTheCap(event.properties ?? {}, order),
		person_properties: pastTheCap(event.person_properties ?? {}, order),
	}));
}

/** Groups whose properties are past the cap. */
export function inflatedGroups(
	groups: readonly MadeGroup[],
	order: "nested first" | "stored",
): MadeGroup[] {
	return groups.map((group) => ({
		...group,
		properties: pastTheCap(group.properties ?? {}, order),
	}));
}
