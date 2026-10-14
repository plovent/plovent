/**
 * Session replay's recording side (REPLAY.md): a `/s/` request read as
 * PostHog's capture reads it, each session's part of it as a block with
 * PostHog's summary row, and a recording played back and deleted.
 */

export {
	type BlockContext,
	type BlockOutcome,
	type BlockSummary,
	buildBlock,
	clockSkewMs,
	compressBlock,
	decompressBlock,
} from "./block.ts";
export {
	type ConsoleLevel,
	type ConsoleLine,
	consoleLevel,
	consoleLevelOf,
	consoleLineOf,
	consoleMessage,
	distinctLines,
	wellFormed,
} from "./console.ts";
export {
	distinctIdOf,
	libraryFromUserAgent,
	normalizeSessionId,
	RecordingRequestError,
	readRecordings,
	recordingEvents,
	recordingSentAt,
	recordingToken,
	type SessionSnapshots,
	sessionIdProblem,
} from "./request.ts";
export {
	EventType,
	hrefFrom,
	IncrementalSource,
	isClick,
	isKeypress,
	isMouseActivity,
	MouseInteraction,
	type SnapshotEvent,
	type SnapshotMode,
	snapshotModeFrom,
} from "./rrweb.ts";
export {
	type DeletedRecording,
	type DeletePorts,
	deleteRecording,
	playback,
	ROWS_IN_FLIGHT_MS,
	recordingExpiry,
	type SessionBlock,
	type SessionBlocks,
	sessionBlocks,
} from "./playback.ts";
export { activeMilliseconds, type SegmentationEvent, toSegmentationEvent } from "./segmentation.ts";
export {
	type ConsoleLogSink,
	type RecordingRowSink,
	type RecordingSettings,
	type RecordingStore,
	type StoredObject,
	type StoredRecordings,
	type StoreRecordingsInput,
	storeRecordings,
} from "./store.ts";
