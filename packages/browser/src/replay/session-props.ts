/*
 * The session's replay properties: what posthog-js's recorder keeps with
 * `register_for_session` (why the recording started, its triggers' states),
 * which every event of the session then carries, or, for its debugging ones,
 * the events posthog-js gives them to.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: which properties go on which
 * events is posthog-js packages/browser/src/posthog-core.ts's
 * `REQUIRED_REPLAY_PROPERTIES` and `isReplayDebugEvent`, and
 * packages/browser/src/extensions/replay/session-recording.ts's
 * `SESSION_DEBUG_PROPERTY_KEYS`.
 *
 * Changed for Plovent: kept in the replay extension's own storage with the
 * session they belong to, where posthog-js keeps them in the tab's
 * sessionStorage and clears them when the session changes. Nothing here
 * imports rrweb: the replay entry reads them before the recorder loads.
 */

import type { BrowserClient } from "../browser-client.ts";
import type { Client, Disposable, KeyValueStore } from "../common/index.ts";

/**
 * Where a held recording waits in the tab's sessionStorage for the tab's next
 * page: the project's own key, as a tab may hold another project's recording.
 */
export const pendingBufferStorageKey = (projectToken: string): string =>
	`plovent_replay_pending_buffer_${JSON.stringify([projectToken])}`;

/** The extension storage key of the session's properties. */
export const SESSION_PROPS_KEY = "session_props";

/**
 * The extension storage key of the person's properties, as flags evaluate
 * with them, which a trigger group's person conditions read: what the client
 * started with, and what identifying set since.
 */
export const PERSON_PROPERTIES_KEY = "person_properties";

/**
 * Keeps the person's properties, as the flags extension keeps them for flags,
 * for a trigger group's person conditions: those the client started with, and
 * what identifying sets since; a reset forgets them. What it returns stops it.
 */
export function trackPersonProperties(client: Partial<BrowserClient> & Client): Disposable[] {
	const disposables: Disposable[] = [];
	const merge = (
		set?: Readonly<Record<string, unknown>>,
		setOnce?: Readonly<Record<string, unknown>>,
	) => {
		const kept = client.kv.get<Record<string, unknown>>(PERSON_PROPERTIES_KEY) ?? {};
		const once: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(setOnce ?? {})) {
			if (!(key in kept)) {
				once[key] = value;
			}
		}
		client.kv.set(PERSON_PROPERTIES_KEY, { ...kept, ...once, ...set });
	};
	try {
		if (Object.keys(client.initialPersonProperties).length > 0) {
			merge(client.initialPersonProperties as Record<string, unknown>);
		}
		if (client.onIdentify) {
			disposables.push(
				client.onIdentify(({ set, setOnce }) => {
					if (set || setOnce) {
						merge(set as Record<string, unknown>, setOnce as Record<string, unknown>);
					}
				}),
			);
		}
		if (client.onReset) {
			disposables.push(client.onReset(() => client.kv.remove(PERSON_PROPERTIES_KEY)));
		}
	} catch (error) {
		client.logger.warn("could not keep the person's properties for recording triggers", error);
	}
	return disposables;
}

/** Why this session's recording started: every event carries it. */
export const SESSION_RECORDING_START_REASON = "$session_recording_start_reason";

/** Set when the recorder could not be loaded. */
export const SDK_DEBUG_RECORDING_SCRIPT_NOT_LOADED = "$sdk_debug_recording_script_not_loaded";

/** What every event carries, which recording buttons and capture diagnostics read. */
export const REQUIRED_REPLAY_PROPERTIES: ReadonlySet<string> = new Set([
	"$recording_status",
	SESSION_RECORDING_START_REASON,
	SDK_DEBUG_RECORDING_SCRIPT_NOT_LOADED,
	"$sdk_debug_replay_url_trigger_status",
	"$sdk_debug_replay_event_trigger_status",
	"$sdk_debug_replay_linked_flag_trigger_status",
	"$sdk_debug_replay_rrweb_error",
	"$sdk_debug_replay_internal_buffer_length",
	"$sdk_debug_replay_flushed_size",
]);

const EVENTS_WITHOUT_REPLAY_DEBUG_PROPERTIES: ReadonlySet<string> = new Set([
	"$feature_flag_called",
	"$$heatmap",
	"$snapshot",
]);

/** How long the other debugging properties wait after an event carried them. */
export const REPLAY_DEBUG_PROPERTIES_INTERVAL_MS = 30_000;

/** Whether an event may carry the debugging properties beyond the required ones. */
export const isReplayDebugEvent = (eventName: string): boolean =>
	eventName.charAt(0) === "$" && !EVENTS_WITHOUT_REPLAY_DEBUG_PROPERTIES.has(eventName);

interface Kept {
	sessionId: string;
	props: Record<string, unknown>;
}

const keptOf = (kv: KeyValueStore): Kept | undefined => {
	const kept = kv.get<Kept>(SESSION_PROPS_KEY);
	return kept && typeof kept.sessionId === "string" && typeof kept.props === "object"
		? kept
		: undefined;
};

/**
 * posthog-js's `register_for_session`: these properties belong to the
 * session, and replace those of a session before it. Writes only what changed.
 */
export function registerForSession(
	kv: KeyValueStore,
	sessionId: string,
	properties: Readonly<Record<string, unknown>>,
): void {
	if (!sessionId) {
		return;
	}
	const kept = keptOf(kv);
	const before = kept?.sessionId === sessionId ? kept.props : {};
	const changed = Object.keys(properties).some(
		(key) => JSON.stringify(before[key]) !== JSON.stringify(properties[key]),
	);
	if (!changed && kept?.sessionId === sessionId) {
		return;
	}
	kv.set(SESSION_PROPS_KEY, { sessionId, props: { ...before, ...properties } });
}

/** The properties this session has registered: none for another session's. */
export function sessionProperties(kv: KeyValueStore, sessionId: string): Record<string, unknown> {
	const kept = keptOf(kv);
	return kept && kept.sessionId === sessionId ? { ...kept.props } : {};
}
