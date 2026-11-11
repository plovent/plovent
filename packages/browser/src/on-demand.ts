/**
 * `@plovent/browser/on-demand`: extensions whose code loads only once the
 * project turns them on, for a page that installs them whatever the project
 * uses, as `@plovent/vite`'s client does, so a page pays only for what its
 * project records.
 *
 * - `sessionReplay`: replay's entry loads where the deployment's remote
 *   config records sessions (`sessionRecording`), or once the page asks it to
 *   record (`startRecording`), and its recorder only once a session is
 *   recorded, as ever. Replay waits for that config before it records in any
 *   case, so nothing is recorded later for it. Until then it answers as
 *   replay does before its config, and every event carries its
 *   `$recording_status`, `awaiting_config` and then, where the project
 *   records no sessions, `disabled`; a `stopRecording` asked for meanwhile is
 *   kept for it.
 * - `flags`: feature flags, what asks `/flags` and refreshes them loaded only
 *   once the page must ask: at once on a page with nothing to read, else when
 *   the visitor changes, a refresh falls due or the site asks. For a site
 *   whose server writes every visitor's flags into the page; on any other
 *   page `@plovent/browser/flags`, which bundles that part, asks one
 *   download sooner.
 */

import { beside } from "./beside.ts";
import type { Client, Disposable } from "./common/index.ts";
import type { SessionRecordingStatus } from "./replay/config.ts";
import type { SessionReplayExtension, SessionReplayOptions } from "./replay/index.ts";

/** Replay's name, as `getExtension` takes it (`SessionReplay`, not imported: its entry would come with it). */
const SESSION_REPLAY = "session-replay";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Replay, loaded by `load` only once the project records sessions or the page asks it to record. */
export function onDemandReplay(
	options: SessionReplayOptions,
	load: () => Promise<SessionReplayExtension>,
): SessionReplayExtension {
	let status: SessionRecordingStatus = options.enabled === false ? "disabled" : "awaiting_config";
	let statusOnEvents: Disposable | undefined;
	return beside<SessionReplayExtension>(
		SESSION_REPLAY,
		async () => {
			const extension = await load();
			// The extension says its own status from here on.
			statusOnEvents?.dispose();
			statusOnEvents = undefined;
			return extension;
		},
		(later) => ({
			get status() {
				return status;
			},
			started: false,
			startRecording: (overrides) => later((extension) => extension.startRecording(overrides)),
			// Kept for replay, should it load: nothing is recorded to stop until it does.
			stopRecording: () => later((extension) => extension.stopRecording(), false),
			addCustomEvent: () => false,
		}),
		(client: Client, wake) => {
			statusOnEvents = client.registerDynamicEventProperties(() => ({
				$recording_status: status,
			}));
			if (options.enabled === false) {
				return undefined;
			}
			// As replay reads it: a failed fetch, or a config without the key, says nothing new.
			return client.onRemoteConfig((result) => {
				if (!result.ok || !isRecord(result.config) || !("sessionRecording" in result.config)) {
					return;
				}
				// A block of settings records; anything else is replay's `false` (`resolveReplayConfig`).
				if (isRecord(result.config.sessionRecording)) {
					wake();
				} else {
					status = "disabled";
				}
			});
		},
	);
}

/** Session replay, its entry loaded only where the project records sessions. */
export const sessionReplay = (options: SessionReplayOptions = {}): SessionReplayExtension =>
	onDemandReplay(options, async () => (await import("./replay/index.ts")).sessionReplay(options));

export { flags } from "./flags/extension.ts";
