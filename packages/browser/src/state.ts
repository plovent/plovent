/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/state.ts.
 *
 * Changed for Plovent: `_remove`, which nothing called, is gone. The visitor's
 * answer can be kept apart from their state (`consentStorage`), in a cookie
 * the site's server reads. And a client handling consent keeps its state in
 * memory until it may keep it on the device (`persist`), as posthog-js's
 * `_is_persistence_disabled` does: cookieless, as posthog-js's sentinel
 * visitor, with nothing read from the device or written to it but the
 * answer; and it forgets what it kept when the visitor says no, as
 * posthog-js's `set_disabled(true)` removes it. The tab's window is let go on
 * `pagehide` rather than `unload` (below).
 */

import type { KeyValueStore, SessionContext } from "./common/index.ts";

import { ADVERTISING_SUFFIX } from "./consent.ts";
import { COOKIELESS_SENTINEL } from "./sentinel.ts";
import { createId } from "./id.ts";
import type { NewSessionReason, StorageLike } from "./types.ts";

type ConsentState = "implicit" | "granted" | "denied";

type StoredValue = [read: boolean, value: unknown];

interface PersistedSession {
	sessionId: string;
	sessionStartTimestamp: number;
	lastActivityTimestamp: number;
	revision: string;
}

interface PersistedState {
	version: 1;
	deviceId: string;
	anonymousId: string;
	distinctId: string;
	isIdentified: boolean;
	groups: Record<string, string>;
	session?: PersistedSession;
	sessionReset?: string;
	extensionData: Record<string, Record<string, unknown>>;
	/** The cookieless visit carried over when the visitor said yes (API.md §5.46). */
	carry?: PersistedCarry;
}

/** A carried visit: asked for, or sealed by the deployment. */
interface PersistedCarry {
	pending?: true;
	token?: string;
}

/** A kept carry, as it may have been kept: a sealed visit's token, or one asked for. */
const readCarry = (value: unknown): PersistedCarry | undefined => {
	if (!isRecord(value)) return undefined;
	if (typeof value.token === "string" && value.token !== "" && value.token.length <= 1000) {
		return { token: value.token };
	}
	return value.pending === true ? { pending: true } : undefined;
};

interface PreparedSession {
	readonly context: SessionContext;
	readonly session: PersistedSession;
	readonly reason: NewSessionReason | undefined;
	readonly rotated: boolean;
	readonly lastActivityWriteTimestamp: number;
	readonly windowStorage: StorageLike | undefined;
	readonly windowStorageResolved: boolean;
	readonly previousWindowId: string;
	readonly previousWindowStorageInitialized: boolean;
	readonly previousPendingReason: "reset" | undefined;
}

const emptyRecord = <T>(): Record<string, T> => Object.create(null) as Record<string, T>;

const cloneJson = <T>(value: T): T => {
	const json = JSON.stringify(value);
	if (json === undefined) {
		throw new TypeError("The value must be JSON-serializable");
	}
	return JSON.parse(json) as T;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const readGroups = (value: unknown): Record<string, string> => {
	const groups = emptyRecord<string>();
	if (isRecord(value)) {
		Object.entries(value).forEach(([key, group]) => {
			if (typeof group === "string") {
				groups[key] = group;
			}
		});
	}
	return groups;
};

const isTimestamp = (value: unknown): value is number =>
	// oxlint-disable-next-line posthog-js/no-direct-number-check
	typeof value === "number" && Number.isFinite(value) && value >= 0;

const readRevision = (value: unknown, fallback?: unknown): string | undefined => {
	if (typeof value === "string" && /^(0|[1-9]\d*)$/.test(value)) {
		return value;
	}
	const number = value === undefined ? fallback : value;
	return isTimestamp(number) && Number.isSafeInteger(number) ? String(number) : undefined;
};

const compareRevisions = (left: string | undefined, right: string | undefined): number => {
	if (left === right) {
		return 0;
	}
	if (left === undefined) {
		return -1;
	}
	if (right === undefined) {
		return 1;
	}
	return left.length === right.length
		? left > right
			? 1
			: -1
		: left.length > right.length
			? 1
			: -1;
};

const incrementRevision = (revision: string): string => {
	const digits = revision.split("");
	for (let index = digits.length - 1; index >= 0; index--) {
		if (digits[index] !== "9") {
			digits[index] = String(Number(digits[index]) + 1);
			return digits.join("");
		}
		digits[index] = "0";
	}
	return `1${digits.join("")}`;
};

const readSession = (value: unknown): PersistedSession | undefined => {
	if (!isRecord(value)) {
		return undefined;
	}

	const { sessionId, sessionStartTimestamp, lastActivityTimestamp } = value;
	const revision = readRevision(value.revision, sessionStartTimestamp);
	if (
		typeof sessionId !== "string" ||
		sessionId.length === 0 ||
		!isTimestamp(sessionStartTimestamp) ||
		!isTimestamp(lastActivityTimestamp) ||
		!revision
	) {
		return undefined;
	}

	return { sessionId, sessionStartTimestamp, lastActivityTimestamp, revision };
};

const readExtensionData = (value: unknown): Record<string, Record<string, unknown>> => {
	const extensionData = emptyRecord<Record<string, unknown>>();
	if (isRecord(value)) {
		Object.entries(value).forEach(([key, data]) => {
			if (isRecord(data)) {
				const namespaceData = emptyRecord<unknown>();
				Object.entries(data).forEach(([dataKey, dataValue]) => {
					namespaceData[dataKey] = dataValue;
				});
				extensionData[key] = namespaceData;
			}
		});
	}
	return extensionData;
};

const createSession = (now: number, revision: string): PersistedSession => ({
	sessionId: createId(),
	sessionStartTimestamp: now,
	lastActivityTimestamp: now,
	revision,
});

const authorityRevision = (state: PersistedState | undefined): string | undefined =>
	state?.session?.revision ?? state?.sessionReset;

const persistedAuthorityWins = (persisted: PersistedState, local: PersistedState): boolean => {
	const persistedRevision = authorityRevision(persisted);
	const localRevision = authorityRevision(local);
	const comparison = compareRevisions(persistedRevision, localRevision);
	if (comparison !== 0) {
		return comparison > 0;
	}
	if (persistedRevision === undefined) {
		return false;
	}
	if (!persisted.session || !local.session) {
		return !!persisted.session !== !!local.session;
	}
	return (
		persisted.session.sessionId !== local.session.sessionId ||
		persisted.session.lastActivityTimestamp > local.session.lastActivityTimestamp
	);
};

const copyAuthority = (target: PersistedState, source: PersistedState): void => {
	delete target.session;
	delete target.sessionReset;
	if (source.session) {
		target.session = source.session;
	} else if (source.sessionReset !== undefined) {
		target.sessionReset = source.sessionReset;
	}
};

const nextRevision = (
	now: number,
	local: PersistedState,
	external: PersistedState | undefined,
): string => {
	const localRevision = authorityRevision(local);
	const externalRevision = authorityRevision(external);
	const latest =
		compareRevisions(localRevision, externalRevision) >= 0 ? localRevision : externalRevision;
	const incremented = latest ? incrementRevision(latest) : "0";
	const clock = readRevision(now) ?? "0";
	return compareRevisions(clock, incremented) > 0 ? clock : incremented;
};

const createInitialState = (deviceId = createId(), anonymousId = deviceId): PersistedState => ({
	version: 1,
	deviceId,
	anonymousId,
	distinctId: anonymousId,
	isIdentified: false,
	groups: emptyRecord<string>(),
	extensionData: emptyRecord<Record<string, unknown>>(),
});

/** posthog-js's cookieless visitor: its sentinel for a distinct id, and no device. */
const cookielessState = (): PersistedState => createInitialState("", COOKIELESS_SENTINEL);

/** The visitor a server chose for the page, which a first visit starts as. */
export interface BootstrapIdentity {
	readonly distinctId: string;
	/** An identified person's id, rather than an anonymous visitor's. */
	readonly isIdentified: boolean;
}

/**
 * A first visit's state from the server's choice: an anonymous visitor's id is
 * the device's too, as a new client's own is; an identified one's keeps a
 * device id of its own, as identify leaves it.
 */
const bootstrapState = (bootstrap: BootstrapIdentity | undefined): PersistedState | undefined => {
	if (!bootstrap) {
		return undefined;
	}
	if (!bootstrap.isIdentified) {
		return createInitialState(bootstrap.distinctId, bootstrap.distinctId);
	}
	const state = createInitialState();
	state.distinctId = bootstrap.distinctId;
	state.isIdentified = true;
	return state;
};

const decodeConsent = (value: unknown): ConsentState | undefined => {
	const normalized = typeof value === "string" ? value.trim().toLowerCase() : value;
	return normalized === true ||
		normalized === 1 ||
		normalized === "1" ||
		normalized === "true" ||
		normalized === "yes"
		? "granted"
		: normalized === false ||
			  normalized === 0 ||
			  normalized === "0" ||
			  normalized === "false" ||
			  normalized === "no"
			? "denied"
			: undefined;
};

const parseState = (value: string | null): PersistedState | undefined => {
	if (!value) {
		return undefined;
	}

	try {
		const parsed: unknown = JSON.parse(value);
		if (!isRecord(parsed) || parsed.version !== 1) {
			return undefined;
		}

		const anonymousId = parsed.anonymousId;
		const distinctId = parsed.distinctId;
		const deviceId = typeof parsed.deviceId === "string" ? parsed.deviceId : anonymousId;
		const hasSession = Object.hasOwn(parsed, "session");
		const hasReset = Object.hasOwn(parsed, "sessionReset");
		const session = readSession(parsed.session);
		const sessionReset = readRevision(parsed.sessionReset);
		if (
			typeof deviceId !== "string" ||
			typeof anonymousId !== "string" ||
			typeof distinctId !== "string" ||
			(hasSession && !session) ||
			(hasReset && !sessionReset) ||
			(session && hasReset)
		) {
			return undefined;
		}

		return {
			version: 1,
			deviceId,
			anonymousId,
			distinctId,
			isIdentified: parsed.isIdentified === true || distinctId !== anonymousId,
			groups: readGroups(parsed.groups),
			...(session ? { session } : {}),
			...(sessionReset ? { sessionReset } : {}),
			extensionData: readExtensionData(parsed.extensionData),
			...(readCarry(parsed.carry) ? { carry: readCarry(parsed.carry) as PersistedCarry } : {}),
		};
	} catch {
		return undefined;
	}
};

/**
 * The visitor posthog-js left behind, for a site switching from it to this
 * client: their distinct id, device id, whether they were identified, and
 * their groups. Read only while this client has no state of its own, so once:
 * from then on its own state is what is kept.
 *
 * posthog-js keeps them under `ph_<token>_posthog`, in localStorage, a cookie
 * or both, and where both hold an identity the cookie's wins. Ported from
 * posthog-js (Apache-2.0, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75: the name from `parseName` in
 * posthog-persistence.ts, the keys from constants.ts, and the cookie's
 * precedence from `localPlusCookieStore` in storage.ts.
 */
const postHogJsVisitor = (
	projectToken: string,
	storage: StorageLike | undefined,
): PersistedState | undefined => {
	// A client told to persist nothing reads nothing either.
	if (!storage) {
		return undefined;
	}
	const token = projectToken.replace(/\+/g, "PL").replace(/\//g, "SL").replace(/=/g, "EQ");
	const name = `ph_${token}_posthog`;
	const local = readJsonObject(() => storage?.getItem(name));
	const cookie = readJsonObject(() => readCookie(name));
	// A null or empty cookie value is skipped, as posthog-js skips it.
	const cookieValue = (key: string): unknown =>
		cookie?.[key] === null || cookie?.[key] === "" ? undefined : cookie?.[key];

	const distinctId = cookieValue("distinct_id") ?? local?.distinct_id;
	if (typeof distinctId !== "string" || distinctId === "") {
		return undefined;
	}
	const storedDevice = cookieValue("$device_id") ?? local?.$device_id;
	const deviceId =
		typeof storedDevice === "string" && storedDevice !== "" ? storedDevice : distinctId;
	const userState = [cookieValue("$user_state"), local?.$user_state].find(
		(state) => state === "anonymous" || state === "identified",
	);
	const identified = userState === undefined ? distinctId !== deviceId : userState === "identified";

	// Identified, the anonymous id was the device id; anonymous, it is the distinct id.
	const state = createInitialState(deviceId, identified ? deviceId : distinctId);
	state.distinctId = distinctId;
	state.isIdentified = identified;
	// posthog-js keeps groups in localStorage only, with the visitor they belong to.
	if (local?.distinct_id === distinctId) {
		state.groups = readGroups(local.$groups);
	}
	return state;
};

const readJsonObject = (
	read: () => string | null | undefined,
): Record<string, unknown> | undefined => {
	try {
		const value = read();
		const parsed: unknown = typeof value === "string" ? JSON.parse(value) : undefined;
		return isRecord(parsed) ? parsed : undefined;
	} catch {
		return undefined;
	}
};

const readCookie = (name: string): string | undefined => {
	const jar = (globalThis as { document?: { cookie?: unknown } }).document?.cookie;
	if (typeof jar !== "string") {
		return undefined;
	}
	for (const part of jar.split(";")) {
		const cookie = part.trimStart();
		if (cookie.startsWith(`${name}=`)) {
			return decodeURIComponent(cookie.slice(name.length + 1));
		}
	}
	return undefined;
};

export const getDefaultStorage = (): StorageLike | undefined => {
	try {
		return globalThis.localStorage;
	} catch {
		return undefined;
	}
};

export const getDefaultSessionStorage = (): StorageLike | undefined => {
	try {
		return globalThis.sessionStorage;
	} catch {
		return undefined;
	}
};

export interface BrowserStateOptions {
	readonly projectToken: string;
	/** Where the visitor's state is kept while it may be: none keeps it in memory. */
	readonly storage: StorageLike | undefined;
	readonly persistenceKey: string | undefined;
	readonly consentPersistenceName: string | undefined;
	/** Where the visitor's answer is kept: `storage` unless another is given. */
	readonly consentStorage?: StorageLike | undefined;
	readonly optOutByDefault: boolean;
	readonly windowStorageFactory: (() => StorageLike | undefined) | undefined;
	readonly onConsentChange: (consent: ConsentState, previousConsent: ConsentState) => void;
	/** The visitor the page's server chose, or how to find them: read only once state may be kept. */
	readonly bootstrap?: BootstrapIdentity | (() => BootstrapIdentity | undefined) | undefined;
	/**
	 * Keep state on the device from the start. Default true; false starts in
	 * memory, cookieless, reading nothing from the device but the answer,
	 * until `persist()`.
	 */
	readonly persist?: boolean | undefined;
}

export class BrowserState {
	private _state: PersistedState;
	private _consent: ConsentState;
	private readonly _stateKey: string;
	readonly consentKey: string;
	private readonly _windowKey: string;
	private readonly _primaryWindowKey: string;
	private _windowId = "";
	private _windowStorage: StorageLike | undefined;
	private _windowStorageInitialized = false;
	private _windowListenerInstalled = false;
	private _lastActivityWriteTimestamp = 0;
	private _pendingSessionReason: "reset" | undefined;
	private _stateReadPending = false;
	/** Whether the visitor was read from the device (`returning`); undefined until it could be read. */
	private _returning: boolean | undefined;
	private _lastConsentValue: unknown = null;
	private _ignoredConsentValue: unknown;
	private _hasIgnoredConsentValue = false;
	/** Where state is kept now: the device's storage while it may be, else none. */
	private _storage: StorageLike | undefined;
	private _cookieless = false;
	/** The visitor this tab kept ahead of a yes (`seedVisitor`), until the yes reads it back. */
	private _seededDeviceId: string | undefined;
	/** The answer about advertising this tab gave, read where none is kept (`advertising`). */
	private _advertising: string | undefined;

	private readonly _deviceStorage: StorageLike | undefined;
	private readonly _consentStorage: StorageLike | undefined;
	private readonly _projectToken: string;
	private readonly _windowStorageFactory: (() => StorageLike | undefined) | undefined;
	private readonly _defaultConsent: ConsentState;
	/** The visitor the page's server chose, until what the device kept is forgotten (`forget`). */
	private _bootstrap: BrowserStateOptions["bootstrap"];
	private readonly _onConsentChange: (consent: ConsentState, previousConsent: ConsentState) => void;
	private readonly _beforeUnload = (): void => {
		this._flushSession();
		this._windowRemove(this._primaryWindowKey);
	};

	constructor(options: BrowserStateOptions) {
		const { projectToken, storage, persistenceKey, consentPersistenceName } = options;
		this._deviceStorage = storage;
		this._consentStorage = options.consentStorage ?? storage;
		this._projectToken = projectToken;
		this._windowStorageFactory = options.windowStorageFactory;
		this._bootstrap = options.bootstrap;
		this._stateKey = persistenceKey ?? `ph_${projectToken}_posthog_browser_v2`;
		const windowPrefix = persistenceKey ?? `ph_${projectToken}`;
		this._windowKey = `${windowPrefix}_window_id`;
		this._primaryWindowKey = `${windowPrefix}_primary_window_exists`;
		this.consentKey =
			consentPersistenceName === undefined
				? `__ph_opt_in_out_${projectToken}`
				: consentPersistenceName;
		this._defaultConsent = options.optOutByDefault ? "denied" : "implicit";
		this._consent = this._defaultConsent;
		this._onConsentChange = options.onConsentChange;

		this._migrateConsent();
		const [consentRead, storedConsent] = this._readConsent();
		if (consentRead) {
			this._lastConsentValue = storedConsent;
			this._consent = decodeConsent(storedConsent) ?? this._defaultConsent;
		}
		if (options.persist === false) {
			this._cookieless = true;
			this._state = cookielessState();
			return;
		}
		this._storage = storage;
		this._state = this._loadState();
	}

	/**
	 * The visitor's state from the device: their own first, then one
	 * posthog-js left, then the one the page's server chose (a server's choice
	 * never replaces a returning visitor), else a new one.
	 */
	private _loadState(): PersistedState {
		const [stateRead, storedState] = this._read(this._stateKey);
		const kept =
			parseState(typeof storedState === "string" ? storedState : null) ??
			(stateRead ? postHogJsVisitor(this._projectToken, this._storage) : undefined);
		const state = kept ?? bootstrapState(this._readBootstrap()) ?? createInitialState();
		this._returning = kept ? true : stateRead ? false : undefined;
		this._state = state;
		this._lastActivityWriteTimestamp = state.session?.lastActivityTimestamp ?? 0;
		this._stateReadPending = !stateRead;
		if (stateRead) {
			this._save();
		}
		return state;
	}

	private _readBootstrap(): BootstrapIdentity | undefined {
		try {
			return typeof this._bootstrap === "function" ? this._bootstrap() : this._bootstrap;
		} catch {
			return undefined;
		}
	}

	/**
	 * Keeps state on the device from now on: the visitor's own, read back, as a
	 * new client would start. What was kept in memory meanwhile, cookieless,
	 * is dropped, as posthog-js resets on opting in from cookieless mode —
	 * unless `carry`, a yes on a cookieless visit with no visitor kept to read
	 * back: then the new visitor is carried from it (API.md §5.46), keeping
	 * what extensions kept in memory, and asking for the visit, sealed, with
	 * their next flags.
	 */
	persist(options: { carry?: boolean } = {}): void {
		if (!this._cookieless && this._storage === this._deviceStorage) {
			return;
		}
		const visit = this._state;
		this._cookieless = false;
		this._storage = this._deviceStorage;
		this._pendingSessionReason = undefined;
		this._clearWindow(false);
		this._loadState();
		this._seededDeviceId = undefined;
		if (options.carry) {
			this._state.carry = { pending: true };
			this._state.extensionData = {
				...cloneJson(visit.extensionData),
				...this._state.extensionData,
			};
			this._save();
		}
	}

	/**
	 * Whether the device keeps a visitor `persist()` would read back: this
	 * client's own, posthog-js's, or the one the page's server chose. Read
	 * only once the visitor has said yes.
	 */
	hasStoredVisitor(): boolean {
		const storage = this._deviceStorage;
		const own = this._storedVisitor();
		return (
			(own !== undefined && own.deviceId !== this._seededDeviceId) ||
			postHogJsVisitor(this._projectToken, storage) !== undefined ||
			bootstrapState(this._readBootstrap()) !== undefined
		);
	}

	/**
	 * Keeps the visitor a yes is about to keep on the device ahead of the answer, where none is
	 * kept: another tab hears of a yes by the answer's own write, and takes up the visitor it then
	 * finds (each tab reads its own copy of the device's storage, which another tab's writes reach
	 * in order), rather than make its own and leave the visitor two people. This tab reads it back
	 * at the yes as the visitor it would have made then, carried from the visit all the same.
	 */
	seedVisitor(): void {
		if (!this._cookieless || this._storedVisitor()) {
			return;
		}
		const storage = this._deviceStorage;
		const visitor =
			postHogJsVisitor(this._projectToken, storage) ??
			bootstrapState(this._readBootstrap()) ??
			createInitialState();
		try {
			storage?.setItem(this._stateKey, JSON.stringify(visitor));
			this._seededDeviceId = storage ? visitor.deviceId : undefined;
		} catch {
			// Another tab then makes its own visitor at the yes.
		}
	}

	/** A visitor kept ahead of a yes that kept none after all: removed, where it is still the one kept. */
	dropSeed(): void {
		const seeded = this._seededDeviceId;
		this._seededDeviceId = undefined;
		if (seeded === undefined || !this._cookieless || this._storedVisitor()?.deviceId !== seeded) {
			return;
		}
		try {
			this._deviceStorage?.removeItem(this._stateKey);
		} catch {
			// What cannot be removed is a visitor without a yes, read back only after one.
		}
	}

	/** This client's visitor as the device keeps it, read whether or not state is kept now. */
	private _storedVisitor(): PersistedState | undefined {
		try {
			return parseState(this._deviceStorage?.getItem(this._stateKey) ?? null);
		} catch {
			return undefined;
		}
	}

	/** The cookieless visit this visitor was carried from; undefined while cookieless. */
	get carry(): Readonly<PersistedCarry> | undefined {
		return this._cookieless ? undefined : this._state.carry;
	}

	/** Keeps the deployment's sealed visit, the carry no longer pending; or forgets one it could not make. */
	carried(token: string | undefined): void {
		if (this._cookieless || !this._state.carry) {
			return;
		}
		if (token) {
			this._state.carry = { token };
		} else {
			delete this._state.carry;
		}
		this._save();
	}

	/**
	 * Keeps nothing on the device from now on: the visitor is posthog-js's
	 * cookieless one, in memory. With `forget`, what was kept on the device
	 * goes too, the visitor's state and their tab's window, as posthog-js
	 * removes its persistence when it is disabled.
	 */
	toMemory(forget: boolean): void {
		if (forget) {
			this.forget();
		}
		this._removeWindowListener();
		this._windowStorage = undefined;
		this._windowStorageInitialized = false;
		this._windowId = "";
		this._storage = undefined;
		this._cookieless = true;
		this._stateReadPending = false;
		this._pendingSessionReason = undefined;
		this._lastActivityWriteTimestamp = 0;
		this._state = cookielessState();
	}

	/**
	 * Removes what this client kept on the device: the visitor's state, and their tab's window.
	 * The visitor the page's server chose (`bootstrap`) goes with them, being who was kept: read
	 * again at a yes on the same page, it would bring back the visitor a no had just forgotten,
	 * where the next page's server, finding no cookie, names none.
	 */
	forget(): void {
		this._bootstrap = undefined;
		try {
			this._deviceStorage?.removeItem(this._stateKey);
		} catch {
			// What cannot be removed is no longer read.
		}
		const windowStorage = this._windowStorage ?? this._windowStorageFactory?.();
		for (const key of [this._windowKey, this._primaryWindowKey]) {
			try {
				windowStorage?.removeItem(key);
			} catch {
				// Window state is the tab's alone, and dies with it.
			}
		}
	}

	/** Whether the visitor is posthog-js's cookieless one, kept in memory. */
	get cookieless(): boolean {
		return this._cookieless;
	}

	prepare(): boolean {
		if (!this._stateReadPending) {
			return true;
		}
		const [read, storedState] = this._read(this._stateKey);
		if (!read) {
			return false;
		}
		this._stateReadPending = false;
		const persisted = parseState(typeof storedState === "string" ? storedState : null);
		if (persisted) {
			this._returning = true;
			this._state = persisted;
			this._lastActivityWriteTimestamp = persisted.session?.lastActivityTimestamp ?? 0;
		} else {
			const posthogJs = postHogJsVisitor(this._projectToken, this._storage);
			this._returning = posthogJs !== undefined;
			this._state = posthogJs ?? this._state;
			this._save(false);
		}
		return true;
	}

	get deviceId(): string {
		return this._state.deviceId;
	}

	/**
	 * Whether the visitor was kept on the device before this page: true for
	 * one read back, this client's own or posthog-js's; false for one made
	 * here or taken from the page's server on a first visit (`bootstrap`);
	 * undefined while cookieless, where nothing is kept, or where the device
	 * could not be read.
	 */
	get returning(): boolean | undefined {
		return this._cookieless || this._storage === undefined ? undefined : this._returning;
	}

	/** Whether state is kept across pages: false with no storage, and while it is kept in memory. */
	get persistent(): boolean {
		return this._storage !== undefined;
	}

	get anonymousId(): string {
		return this._state.anonymousId;
	}

	get distinctId(): string {
		return this._state.distinctId;
	}

	get isIdentified(): boolean {
		return this._state.isIdentified;
	}

	get groups(): Record<string, string> {
		return { ...this._state.groups };
	}

	get session(): SessionContext {
		const session = this._state.session;
		return session && this._windowId
			? {
					sessionId: session.sessionId,
					windowId: this._windowId,
					sessionStartTimestamp: session.sessionStartTimestamp,
				}
			: { sessionId: "", windowId: "", sessionStartTimestamp: 0 };
	}

	get consent(): ConsentState {
		return this.refreshConsent();
	}

	refreshConsent(): ConsentState {
		const [read, value] = this._readConsent();
		return read ? this.observeConsent(value) : this._consent;
	}

	observeConsent(value: unknown): ConsentState {
		if (this._hasIgnoredConsentValue && value === this._ignoredConsentValue) {
			return this._consent;
		}
		this._hasIgnoredConsentValue = false;
		this._lastConsentValue = value;
		this._applyConsent(decodeConsent(value) ?? this._defaultConsent);
		return this._consent;
	}

	identify(distinctId: string): void {
		// Identified as someone else, with no reset between: the anonymous id was merged into
		// the person identified before, so this one gets a new one, merged into no one, rather
		// than be named by theirs (a site's Worker names a visitor by it).
		if (this._state.isIdentified && this._state.distinctId !== distinctId) {
			this._state.anonymousId = createId();
		}
		this._state.distinctId = distinctId;
		this._state.isIdentified = true;
		this._save();
	}

	group(type: string, key: string): boolean {
		if (this._state.groups[type] === key) {
			return false;
		}
		this._state.groups[type] = key;
		this._save();
		return true;
	}

	prepareSessionForEvent(now = Date.now()): PreparedSession {
		const safeNow = isTimestamp(now) ? now : 0;
		const [sharedRead, external] = this._readPersistedState();
		let session = this._state.session;
		let lastActivityWriteTimestamp = this._lastActivityWriteTimestamp;
		let adoptedAfterReset = false;
		if (sharedRead && external && persistedAuthorityWins(external, this._state)) {
			session = external.session;
			if (session) {
				lastActivityWriteTimestamp = session.lastActivityTimestamp;
				adoptedAfterReset = this._pendingSessionReason === "reset";
			}
		}

		const pendingReason = this._pendingSessionReason;
		const idle = session ? Math.abs(safeNow - session.lastActivityTimestamp) > 1_800_000 : false;
		const maximum = session
			? Math.abs(safeNow - session.sessionStartTimestamp) > 86_400_000
			: false;
		const rotated = !!(pendingReason || !session || idle || maximum);
		const reason = adoptedAfterReset
			? "reset"
			: (pendingReason ?? (idle ? "idleTimeout" : maximum ? "maxLength" : undefined));
		const preparedSession = rotated
			? createSession(safeNow, nextRevision(safeNow, this._state, external))
			: { ...session!, lastActivityTimestamp: Math.max(safeNow, session!.lastActivityTimestamp) };
		const window = this._prepareWindow(rotated);
		return {
			context: {
				sessionId: preparedSession.sessionId,
				windowId: window.windowId,
				sessionStartTimestamp: preparedSession.sessionStartTimestamp,
			},
			session: preparedSession,
			reason,
			rotated,
			lastActivityWriteTimestamp,
			windowStorage: window.storage,
			windowStorageResolved: window.storageResolved,
			previousWindowId: this._windowId,
			previousWindowStorageInitialized: this._windowStorageInitialized,
			previousPendingReason: this._pendingSessionReason,
		};
	}

	sessionAdmitted(prepared: PreparedSession): boolean {
		const [, external] = this._readPersistedState();
		const preparedState = { ...this._state, session: prepared.session };
		delete preparedState.sessionReset;
		if (external && persistedAuthorityWins(external, preparedState)) {
			return false;
		}

		this._state.session = prepared.session;
		delete this._state.sessionReset;
		this._pendingSessionReason = undefined;
		this._windowId = prepared.context.windowId;
		this._initializeWindowStorage(prepared.windowStorage, prepared.windowStorageResolved);
		this._setWindowId(prepared.context.windowId);

		if (prepared.rotated) {
			this._lastActivityWriteTimestamp = prepared.session.lastActivityTimestamp;
			this._save();
		} else if (
			Math.abs(prepared.session.lastActivityTimestamp - prepared.lastActivityWriteTimestamp) >=
			60_000
		) {
			this._lastActivityWriteTimestamp = prepared.session.lastActivityTimestamp;
			this._save();
		} else {
			this._lastActivityWriteTimestamp = prepared.lastActivityWriteTimestamp;
		}

		const [, committed] = this._readPersistedState();
		if (committed && persistedAuthorityWins(committed, preparedState)) {
			copyAuthority(this._state, committed);
			this._pendingSessionReason = prepared.previousPendingReason;
			this._lastActivityWriteTimestamp = committed.session?.lastActivityTimestamp ?? 0;
			if (prepared.previousWindowStorageInitialized) {
				this._setWindowId(prepared.previousWindowId);
			} else {
				this._clearWindow(true);
			}
			return false;
		}
		return true;
	}

	reset(): void {
		// A cookieless visitor is posthog-js's sentinel one again, with nothing to rotate.
		if (this._cookieless) {
			this._state = cookielessState();
			this._pendingSessionReason = undefined;
			return;
		}
		const [, external] = this._readPersistedState();
		const now = Date.now();
		const safeNow = isTimestamp(now) ? now : 0;
		const resetRevision = nextRevision(safeNow, this._state, external);
		this._state = createInitialState(this._state.deviceId, createId());
		this._state.sessionReset = resetRevision;
		this._lastActivityWriteTimestamp = 0;
		this._pendingSessionReason = "reset";
		this._clearWindow(true);
		this._save(false);
	}

	dispose(): void {
		this._flushSession();
		this._removeWindowListener();
		this._windowRemove(this._primaryWindowKey);
	}

	// The answer is written before it is applied, so that whatever reads it back
	// while hearing of it reads the answer, not the one before.
	optIn(): boolean {
		const written = this._writeConsent("1");
		this._applyConsent("granted");
		this._save();
		return written;
	}

	optOut(): boolean {
		const written = this._writeConsent("0");
		this._applyConsent("denied");
		return written;
	}

	/**
	 * The visitor's answer about advertising, kept beside their answer under
	 * the consent key with `_ads`, `1` or `0`: read where it is kept, so
	 * another tab's is read too; this tab's own where it could not be kept.
	 * Undefined until they answer it.
	 */
	get advertising(): "granted" | "denied" | undefined {
		let kept: unknown = null;
		try {
			kept = this._consentStorage?.getItem(this.consentKey + ADVERTISING_SUFFIX) ?? null;
		} catch {
			// What cannot be read is this tab's own.
		}
		const answer = decodeConsent(kept ?? this._advertising);
		return answer === "implicit" ? undefined : answer;
	}

	setAdvertising(granted: boolean): void {
		const value = granted ? "1" : "0";
		this._advertising = value;
		try {
			this._consentStorage?.setItem(this.consentKey + ADVERTISING_SUFFIX, value);
		} catch {
			// Kept in this tab alone.
		}
	}

	/**
	 * Forgets the visitor's answer, as posthog-js's `clear_opt_in_out_capturing`
	 * does: consent is the default again until they answer, their answer
	 * about advertising with it.
	 */
	clearConsent(): void {
		this._advertising = undefined;
		try {
			this._consentStorage?.removeItem(this.consentKey + ADVERTISING_SUFFIX);
		} catch {
			// What cannot be removed is read still, as the answer is below.
		}
		try {
			this._consentStorage?.removeItem(this.consentKey);
			this._lastConsentValue = null;
			this._hasIgnoredConsentValue = false;
		} catch {
			// What cannot be removed is still there to read: this client ignores it.
			this._ignoredConsentValue = this._lastConsentValue;
			this._hasIgnoredConsentValue = true;
		}
		this._applyConsent(this._defaultConsent);
	}

	keyValueStore(namespace: string, canAccess: () => boolean = () => true): KeyValueStore {
		const values = (): Record<string, unknown> =>
			(this._state.extensionData[namespace] ??= emptyRecord<unknown>());
		const read = (key: string): unknown => {
			if (!canAccess()) {
				return undefined;
			}
			const value = values()[key];
			return value === undefined ? undefined : cloneJson(value);
		};

		return {
			initialize(): void {},
			get: (<T = unknown>(keyOrKeys: string | readonly string[]): T | Partial<T> | undefined => {
				if (typeof keyOrKeys === "string") {
					return read(keyOrKeys) as T | undefined;
				}
				const entries = emptyRecord<unknown>();
				for (const key of keyOrKeys) {
					const value = read(key);
					if (value !== undefined) {
						entries[key] = value;
					}
				}
				return entries as Partial<T>;
			}) as KeyValueStore["get"],
			set: ((keyOrValues: string | Record<string, unknown>, value?: unknown): void => {
				if (!canAccess()) {
					return;
				}
				const namespaceValues = values();
				const entries = typeof keyOrValues === "string" ? { [keyOrValues]: value } : keyOrValues;
				for (const [key, entry] of Object.entries(entries)) {
					if (entry === undefined) {
						delete namespaceValues[key];
					} else {
						namespaceValues[key] = cloneJson(entry);
					}
				}
				this._save();
			}) as KeyValueStore["set"],
			remove: (keyOrKeys: string | readonly string[]): void => {
				if (!canAccess()) {
					return;
				}
				const namespaceValues = values();
				for (const key of typeof keyOrKeys === "string" ? [keyOrKeys] : keyOrKeys) {
					delete namespaceValues[key];
				}
				this._save();
			},
		};
	}

	private _readPersistedState(): [read: boolean, state?: PersistedState] {
		if (!this._storage) {
			return [false];
		}
		const [read, value] = this._read(this._stateKey);
		if (!read) {
			return [false];
		}
		if (value === null) {
			return [true];
		}
		if (typeof value !== "string") {
			return [false];
		}
		const state = parseState(value);
		return state ? [true, state] : [false];
	}

	private _prepareWindow(rotated: boolean): {
		windowId: string;
		storage: StorageLike | undefined;
		storageResolved: boolean;
	} {
		if (rotated || this._windowId) {
			return {
				windowId: rotated ? createId() : this._windowId,
				storage: undefined,
				storageResolved: false,
			};
		}

		const storage = this._cookieless ? undefined : this._windowStorageFactory?.();
		let lastWindowId: string | null = null;
		let primaryWindowExists: string | null = null;
		try {
			lastWindowId = storage?.getItem(this._windowKey) ?? null;
		} catch {
			// A fresh in-memory window remains available.
		}
		try {
			primaryWindowExists = storage?.getItem(this._primaryWindowKey) ?? null;
		} catch {
			// A fresh in-memory window remains available.
		}
		const reusable =
			lastWindowId && (!primaryWindowExists || this._isReload()) ? lastWindowId : undefined;
		return { windowId: reusable ?? createId(), storage, storageResolved: true };
	}

	private _initializeWindowStorage(
		preparedStorage: StorageLike | undefined = undefined,
		storageResolved = false,
	): void {
		if (this._windowStorageInitialized) {
			return;
		}
		this._windowStorageInitialized = true;
		this._windowStorage = storageResolved
			? preparedStorage
			: this._cookieless
				? undefined
				: this._windowStorageFactory?.();
		const lastWindowId = this._windowRead(this._windowKey);
		const primaryWindowExists = this._windowRead(this._primaryWindowKey);
		if (lastWindowId && (!primaryWindowExists || this._isReload())) {
			this._windowId = lastWindowId;
		} else if (primaryWindowExists) {
			this._windowRemove(this._windowKey);
		}
		if (!this._windowStorage) {
			return;
		}
		// `pagehide` beside `beforeunload`, where browser-next listens for `unload`: it fires
		// wherever `unload` does, and costs the page nothing. An `unload` listener keeps a
		// page out of Chrome's and Firefox's back-forward caches, and in Firefox (154) gets
		// the page's first `pagehide` listener cut short, with no exception to catch, as the
		// visitor leaves for another site or closes the tab: the web context's `$pageleave`
		// was lost so.
		for (const event of ["beforeunload", "pagehide"]) {
			// oxlint-disable-next-line posthog-js/no-add-event-listener
			globalThis.addEventListener?.(event, this._beforeUnload);
		}
		this._windowListenerInstalled = true;
		this._windowSet(this._primaryWindowKey, "1");
	}

	private _isReload(): boolean {
		return (
			(
				globalThis.performance?.getEntriesByType?.("navigation")[0] as
					| PerformanceNavigationTiming
					| undefined
			)?.type === "reload"
		);
	}

	private _setWindowId(windowId: string): void {
		this._windowId = windowId;
		this._windowSet(this._windowKey, windowId);
	}

	private _clearWindow(removeWindow: boolean): void {
		this._removeWindowListener();
		if (removeWindow) {
			this._windowRemove(this._windowKey);
		}
		this._windowRemove(this._primaryWindowKey);
		this._windowStorage = undefined;
		this._windowStorageInitialized = false;
		this._windowId = "";
	}

	private _removeWindowListener(): void {
		if (!this._windowListenerInstalled) {
			return;
		}
		for (const event of ["beforeunload", "pagehide"]) {
			globalThis.removeEventListener?.(event, this._beforeUnload);
		}
		this._windowListenerInstalled = false;
	}

	private _flushSession(): void {
		const session = this._state.session;
		if (!session || session.lastActivityTimestamp === this._lastActivityWriteTimestamp) {
			return;
		}
		const [sharedRead, sharedState] = this._readPersistedState();
		const shared = sharedState?.session;
		if (
			sharedRead &&
			(!shared ||
				shared.revision !== session.revision ||
				shared.sessionId !== session.sessionId ||
				shared.sessionStartTimestamp !== session.sessionStartTimestamp ||
				shared.lastActivityTimestamp > session.lastActivityTimestamp)
		) {
			return;
		}
		this._lastActivityWriteTimestamp = session.lastActivityTimestamp;
		this._save(false);
	}

	private _windowRead(key: string): string | null {
		try {
			return this._windowStorage?.getItem(key) ?? null;
		} catch {
			return null;
		}
	}

	private _windowSet(key: string, value: string): void {
		try {
			this._windowStorage?.setItem(key, value);
		} catch {
			// Window IDs remain usable in memory.
		}
	}

	private _windowRemove(key: string): void {
		try {
			this._windowStorage?.removeItem(key);
		} catch {
			// Window state is already clear in memory.
		}
	}

	private _applyConsent(consent: ConsentState): void {
		if (consent === this._consent) {
			return;
		}
		const previousConsent = this._consent;
		this._consent = consent;
		try {
			this._onConsentChange(consent, previousConsent);
		} catch {
			// The consent transition remains authoritative when host reactions fail.
		}
	}

	private _save(preserveSession = true): void {
		if (!this.prepare()) {
			return;
		}

		let state = this._state;
		if (preserveSession) {
			const [read, persisted] = this._readPersistedState();
			if (read && persisted && persistedAuthorityWins(persisted, state)) {
				state = { ...state };
				copyAuthority(state, persisted);
			}
		}
		try {
			this._storage?.setItem(this._stateKey, JSON.stringify(state));
		} catch {
			// Storage failure changes persistence, not capture behavior.
		}
	}

	private _writeConsent(value: "0" | "1"): boolean {
		const storage = this._consentStorage;
		if (!storage) {
			this._ignoredConsentValue = this._lastConsentValue;
			this._hasIgnoredConsentValue = true;
			return false;
		}
		try {
			storage.setItem(this.consentKey, value);
			this._lastConsentValue = value;
			this._hasIgnoredConsentValue = false;
			return true;
		} catch {
			this._ignoredConsentValue = this._lastConsentValue;
			this._hasIgnoredConsentValue = true;
			return false;
		}
	}

	/** The visitor's answer as kept: read whether or not state is kept on the device. */
	private _readConsent(): StoredValue {
		const storage = this._consentStorage;
		if (!storage) {
			return [true, null];
		}
		try {
			return [true, storage.getItem(this.consentKey)];
		} catch {
			return [false, null];
		}
	}

	/**
	 * An answer kept in the device's storage, where it is now kept elsewhere (a
	 * cookie): moved there, as posthog-js's `ConsentManager` moves it between
	 * its stores, so a visitor who answered before keeps their answer.
	 */
	private _migrateConsent(): void {
		const from = this._deviceStorage;
		const to = this._consentStorage;
		if (!from || !to || from === to) {
			return;
		}
		try {
			const previous = from.getItem(this.consentKey);
			if (previous === null) {
				return;
			}
			const decoded = decodeConsent(previous);
			if (to.getItem(this.consentKey) === null && decoded !== undefined) {
				to.setItem(this.consentKey, decoded === "granted" ? "1" : "0");
			}
			from.removeItem(this.consentKey);
		} catch {
			// The answer stays where it was, and reads as none here.
		}
	}

	private _read(key: string): StoredValue {
		if (!this._storage) {
			return [true, null];
		}
		try {
			return [true, this._storage.getItem(key)];
		} catch {
			return [false, null];
		}
	}
}
