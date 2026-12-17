/*
 * What the client keeps on the device: the visitor, their session, their
 * consent and the events not yet sent. The core reads and writes its storage
 * as it goes, at once, as a page's localStorage is; a device's storage
 * answers later. So a store is read whole into memory when the client starts,
 * served from there, and written back whole, at most once per its interval
 * and at once when the app goes to the background, as posthog-react-native's
 * storage is.
 *
 * Where, in order: a file in the app's document directory (`expo-file-system`,
 * which Expo apps have, and which the system never clears), else
 * AsyncStorage (`@react-native-async-storage/async-storage`), else memory,
 * where nothing outlives the app's process.
 *
 * A store can be held (`hold`), where the person has not agreed to the app
 * keeping anything on their device: it is served from memory as before, but
 * only the keys it is held to are written, their answer, until it is let go
 * (`release`).
 */

import type { StorageLike } from "./core.ts";

export type StorageKind = "file" | "async-storage" | "memory";

/** Where a store's contents live: read and written whole, by name. */
export interface StoreBackend {
	readonly kind: StorageKind;
	read(name: string): Promise<string | null>;
	write(name: string, contents: string): Promise<void>;
}

/** The part of `expo-file-system` (SDK 54 and later) a store uses. */
export interface ExpoFileSystemLike {
	File: new (...uris: unknown[]) => {
		readonly exists: boolean;
		text(): Promise<string>;
		write(contents: string): Promise<void> | void;
		create(options?: { overwrite?: boolean }): void;
		delete(): void;
		move(destination: unknown): Promise<void> | void;
	};
	Paths: { readonly document: unknown };
}

/** The part of AsyncStorage a store uses. */
export interface AsyncStorageLike {
	getItem(key: string): Promise<string | null>;
	setItem(key: string, value: string): Promise<void>;
}

const parses = (contents: string | null): contents is string => {
	if (contents === null) return false;
	try {
		JSON.parse(contents);
		return true;
	} catch {
		return false;
	}
};

/**
 * Files in the app's document directory. Each is written beside itself
 * first (`.tmp`) and then moved over, so a write cut off leaves the last
 * whole one; one cut off between the two is read from the copy beside it.
 */
export function fileBackend(fs: ExpoFileSystemLike): StoreBackend {
	const at = (name: string) => new fs.File(fs.Paths.document, name);
	const readFile = async (name: string): Promise<string | null> => {
		const file = at(name);
		if (!file.exists) return null;
		return file.text();
	};
	return {
		kind: "file",
		async read(name) {
			const contents = await readFile(name);
			if (parses(contents)) return contents;
			const beside = await readFile(`${name}.tmp`).catch(() => null);
			return parses(beside) ? beside : contents;
		},
		async write(name, contents) {
			const temp = at(`${name}.tmp`);
			temp.create({ overwrite: true });
			await temp.write(contents);
			const file = at(name);
			if (file.exists) file.delete();
			await temp.move(file);
		},
	};
}

export function asyncStorageBackend(storage: AsyncStorageLike): StoreBackend {
	return {
		kind: "async-storage",
		read: (name) => storage.getItem(name),
		write: (name, contents) => storage.setItem(name, contents),
	};
}

export function memoryBackend(): StoreBackend {
	return { kind: "memory", read: async () => null, write: async () => {} };
}

export interface StoreModules {
	fileSystem?: ExpoFileSystemLike | undefined;
	asyncStorage?: AsyncStorageLike | undefined;
}

/** The first of the backends asked for that the app has, else memory. */
export function chooseBackend(
	preference: StorageKind | undefined,
	modules: StoreModules,
): StoreBackend {
	const order: StorageKind[] = preference ? [preference] : ["file", "async-storage"];
	for (const kind of order) {
		if (kind === "file" && modules.fileSystem?.File && modules.fileSystem.Paths) {
			return fileBackend(modules.fileSystem);
		}
		if (kind === "async-storage" && modules.asyncStorage) {
			return asyncStorageBackend(modules.asyncStorage);
		}
	}
	return memoryBackend();
}

/** A store's name for a project: its token, kept to what a file name may hold. */
export const storeName = (projectToken: string, part: string): string =>
	`.plovent-${projectToken.replace(/[^A-Za-z0-9_-]/gu, "_")}-${part}.json`;

/**
 * One store: its values in memory, served at once, written back whole. A
 * value may be given as a function, read only when the store is written, for
 * one that changes often and costs something to write out.
 */
export class DeviceStore implements StorageLike {
	readonly kind: StorageKind;
	private readonly _values = new Map<string, string | (() => string | null)>();
	private _timer: ReturnType<typeof setTimeout> | undefined;
	private _writing: Promise<void> = Promise.resolve();
	private _changed = false;
	/** While held, the only keys written. */
	private _held: ReadonlySet<string> | undefined;

	private constructor(
		private readonly _backend: StoreBackend,
		private readonly _name: string,
		private readonly _interval: number,
		private readonly _onError: (error: unknown) => void,
	) {
		this.kind = _backend.kind;
	}

	/**
	 * Reads the store; one that cannot be read or parsed starts empty, and
	 * says so. With `read: false`, it starts empty without reading.
	 */
	static async open(
		backend: StoreBackend,
		name: string,
		options: { interval?: number; onError?: (error: unknown) => void; read?: boolean } = {},
	): Promise<DeviceStore> {
		const store = new DeviceStore(
			backend,
			name,
			options.interval ?? 100,
			options.onError ?? (() => {}),
		);
		if (options.read === false) return store;
		try {
			const contents = await backend.read(name);
			if (contents !== null) {
				const parsed: unknown = JSON.parse(contents);
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
					for (const [key, value] of Object.entries(parsed)) {
						if (typeof value === "string") store._values.set(key, value);
					}
				}
			}
		} catch (error) {
			store._onError(error);
		}
		return store;
	}

	getItem(key: string): string | null {
		const value = this._values.get(key);
		return typeof value === "function" ? value() : (value ?? null);
	}

	setItem(key: string, value: string): void {
		this._values.set(key, value);
		this._schedule(key);
	}

	removeItem(key: string): void {
		if (this._values.delete(key)) this._schedule(key);
	}

	/** Keeps the value a function gives, read when the store is next written. */
	setLater(key: string, value: () => string | null): void {
		this._values.set(key, value);
		this._schedule(key);
	}

	/**
	 * From here on, writes only `keys`, and only when one of them changes: the
	 * rest stays in memory. `forget` drops the rest from memory too, unwritten;
	 * `erase` writes the store once now with only `keys`, which takes the rest
	 * off the device.
	 */
	hold(keys: readonly string[], options: { forget?: boolean; erase?: boolean } = {}): void {
		const held = new Set(keys);
		this._held = held;
		if (options.forget) {
			// A map goes on past a key deleted as it is read.
			for (const key of this._values.keys()) if (!held.has(key)) this._values.delete(key);
		}
		if (options.erase) this._schedule();
	}

	/** Whether the store is held (`hold`). */
	get held(): boolean {
		return this._held !== undefined;
	}

	/** Writes all of it again, and at once. */
	release(): Promise<void> {
		if (this._held === undefined) return this._writing;
		this._held = undefined;
		this._changed = true;
		return this.persist();
	}

	/** Writes what changed now, after any write under way. */
	persist(): Promise<void> {
		if (this._timer !== undefined) {
			clearTimeout(this._timer);
			this._timer = undefined;
		}
		if (!this._changed || this.kind === "memory") {
			this._changed = false;
			return this._writing;
		}
		this._changed = false;
		const contents: Record<string, string> = {};
		for (const key of this._values.keys()) {
			if (this._held && !this._held.has(key)) continue;
			const value = this.getItem(key);
			if (value !== null) contents[key] = value;
		}
		const text = JSON.stringify(contents);
		this._writing = this._writing
			.then(() => this._backend.write(this._name, text))
			.catch((error: unknown) => this._onError(error));
		return this._writing;
	}

	/** Marks the store to be written, unless held and `key` is not one it writes. */
	private _schedule(key?: string): void {
		if (key !== undefined && this._held && !this._held.has(key)) return;
		this._changed = true;
		if (this._timer !== undefined || this.kind === "memory") return;
		this._timer = setTimeout(() => {
			this._timer = undefined;
			void this.persist();
		}, this._interval);
	}
}
