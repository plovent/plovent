/**
 * The recorder's parts that a page loads only when its recording uses them:
 * rrweb's console plugin, network capture, JSON-LD capture, version 2's
 * trigger groups and fflate's synchronous gzip, each a chunk of its own. The replay entry works out which a
 * recording needs from its config (`partsFor`), loads them in parallel with
 * the recorder before rrweb starts, since rrweb takes its plugins when it
 * starts, and hands them to the recorder.
 *
 * Nothing here imports a part: each is a dynamic import, so the replay entry
 * stays small and a page without, say, network capture never downloads it.
 */

import {
	networkCaptureAllowedHere,
	networkPayloadCaptureOf,
	type ReplayConfig,
	type SessionReplayOptions,
} from "./config.ts";

/** The parts, by name, as their chunks export them. */
export interface LoadedParts {
	/** rrweb's console plugin, where a project records console logs. */
	console?: typeof import("./console-capture.ts");
	/** Network capture, where the project or the integrator turns it on. */
	network?: typeof import("./network-capture.ts");
	/** JSON-LD capture, with `captureJsonLd`. */
	jsonLd?: typeof import("./json-ld.ts");
	/** Version 2's trigger groups, where remote config sends them. */
	triggerGroups?: typeof import("./trigger-groups.ts");
	/**
	 * fflate's synchronous gzip (sync-gzip.ts): before rrweb starts on a
	 * browser without its own gzip, else when the page is idle once it has.
	 */
	gzip?: typeof import("./fflate-gzip.ts");
}

export type PartName = keyof LoadedParts;

/** How each part loads: a dynamic import of its chunk. */
export type PartLoaders = {
	readonly [Name in PartName]: () => Promise<NonNullable<LoadedParts[Name]>>;
};

export const PART_LOADERS: PartLoaders = {
	console: () => import("./console-capture.ts"),
	network: () => import("./network-capture.ts"),
	jsonLd: () => import("./json-ld.ts"),
	triggerGroups: () => import("./trigger-groups.ts"),
	gzip: () => import("./fflate-gzip.ts"),
};

/**
 * Parts a recording cannot do without: one that fails to load stops the
 * recording rather than letting it decide what to record differently. The
 * others are left out of a recording whose page could not load them.
 */
export const REQUIRED_PARTS: ReadonlySet<PartName> = new Set<PartName>(["triggerGroups"]);

/** What the recorder reads its parts from, and asks for the one it loads itself (fflate's) through. */
export interface PartsHost {
	readonly loaded: Readonly<LoadedParts>;
	load?(names: readonly PartName[]): Promise<PartName[]>;
}

/**
 * Whether the browser gzips by itself (`CompressionStream`), as gzip.ts's
 * `isGzipSupported` asks, here so that the replay entry does not import it.
 */
const browserGzips = (): boolean =>
	"CompressionStream" in globalThis &&
	"TextEncoder" in globalThis &&
	"Response" in globalThis &&
	typeof Response.prototype.blob === "function";

/** The parts a recording with this config needs. */
export function partsFor(config: ReplayConfig, options: SessionReplayOptions): PartName[] {
	const parts: PartName[] = [];
	if (config.consoleLogs) {
		parts.push("console");
	}
	if (networkPayloadCaptureOf(options, config) && networkCaptureAllowedHere(options)) {
		parts.push("network");
	}
	if (options.captureJsonLd === true) {
		parts.push("jsonLd");
	}
	if (config.version === 2 && config.triggerGroups.length > 0) {
		parts.push("triggerGroups");
	}
	// Without the browser's own gzip, every compressed event is fflate's.
	if (options.compressEvents !== false && !browserGzips()) {
		parts.push("gzip");
	}
	return parts;
}

/** The parts a replay extension has loaded, or tried to, for its recorder. */
export class RecorderParts implements PartsHost {
	readonly loaded: LoadedParts = {};
	private readonly _failed = new Set<PartName>();
	private readonly _loading = new Map<PartName, Promise<void>>();

	constructor(private readonly _loaders: PartLoaders = PART_LOADERS) {}

	/** Whether each of these has loaded or failed to. */
	settled(names: readonly PartName[]): boolean {
		return names.every((name) => name in this.loaded || this._failed.has(name));
	}

	/** Which of these failed to load. */
	failed(names: readonly PartName[]): PartName[] {
		return names.filter((name) => this._failed.has(name));
	}

	/**
	 * Loads these in parallel, those not loaded or failed already, and says
	 * which of them failed. A part that failed is not asked for again: on a
	 * page whose content blocker refused it, it would fail again.
	 */
	async load(names: readonly PartName[]): Promise<PartName[]> {
		await Promise.all(names.map((name) => this._loadOne(name)));
		return this.failed(names);
	}

	private _loadOne(name: PartName): Promise<void> {
		if (name in this.loaded || this._failed.has(name)) {
			return Promise.resolve();
		}
		let loading = this._loading.get(name);
		if (!loading) {
			loading = this._loaders[name]()
				.then((part) => {
					(this.loaded as Record<PartName, unknown>)[name] = part;
				})
				.catch(() => {
					this._failed.add(name);
				})
				.finally(() => {
					this._loading.delete(name);
				});
			this._loading.set(name, loading);
		}
		return loading;
	}
}
