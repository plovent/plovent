/*
 * Session replay's recorder: `@plovent/react-native-replay`'s JavaScript,
 * which an app has where it has that package (optional.ts requires it), and
 * what the client asks of it. Its native module takes the screenshots; its
 * JavaScript decides when and sends them, as an extension of the client's
 * core. Neither is in this package, so an app that doesn't record carries
 * none of it.
 */

import type { Extension } from "./core.ts";
import type { PloventReplayOptions } from "./types.ts";

/** The recorder's protocol this client speaks: a recorder that says another is left alone. */
export const RECORDER_PROTOCOL = 1;

/** What the recorder asks of the client beyond the core's. */
export interface RecorderGates {
	/** Whether the person may be remembered: consent's "full" mode. */
	remembers(): boolean;
	/** The screen the app last named. */
	screenName(): string | undefined;
	debug: boolean;
}

/** The recorder, an extension of the client's core. */
export interface DeviceRecorder extends Extension {
	/** Whether the native module is taking screenshots. */
	readonly started: boolean;
	start(override?: boolean): void;
	stop(): void;
	setScreen(name: string | undefined): void;
	flush(): void;
	refresh(): void;
}

/** Makes the recorder with the client's options for it. */
export type RecorderFactory = (
	options: PloventReplayOptions,
	gates: RecorderGates,
) => DeviceRecorder;

/**
 * The recorder for the native module on `scope`, from the package's
 * JavaScript the app has: none where either is missing, as in Expo Go, or
 * where the package speaks another protocol.
 */
export function recorderOf(module: unknown, scope: unknown): RecorderFactory | undefined {
	try {
		const recorder = module as { protocol?: unknown; recorderFor?: unknown } | undefined;
		if (recorder?.protocol !== RECORDER_PROTOCOL || typeof recorder.recorderFor !== "function") {
			return undefined;
		}
		const factory: unknown = recorder.recorderFor(scope);
		return typeof factory === "function" ? (factory as RecorderFactory) : undefined;
	} catch {
		return undefined;
	}
}
