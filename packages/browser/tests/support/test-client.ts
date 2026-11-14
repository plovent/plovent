/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/browser-common/tests/helpers/test-client.ts.
 *
 * Changed for Plovent: the client also hears identify, group and reset
 * (`BrowserClient`), and changes of consent, which tests publish themselves;
 * and it says whether it keeps anything across pages (`persistent`) and which
 * requests are its own (`isIngestionEndpoint`).
 */

import type { BrowserClient, GroupInfo, IdentifyInfo } from "../../src/browser-client.ts";
import type {
	ApiResponse,
	CapturedEventInfo,
	ConsentChange,
	CaptureOptions,
	Client,
	Disposable,
	EventPropertyContext,
	KeyValueStore,
	Logger,
	Properties,
	RemoteConfig,
	RemoteConfigResult,
	SendRequestInit,
	SessionContext,
} from "../../src/common/index.ts";
import { createDisposable, Publisher } from "../../src/common/index.ts";

export interface TestCapturedEvent {
	event: string;
	properties: Record<string, unknown>;
	options: CaptureOptions | undefined;
}

export interface TestSentRequest {
	path: string;
	init: SendRequestInit | undefined;
}

export interface TestClientOptions {
	projectToken?: string;
	distinctId?: string;
	anonymousId?: string;
	groups?: Record<string, string>;
	session?: SessionContext;
	canCapture?: boolean;
	persistent?: boolean;
	cookieless?: boolean;
	isIngestionEndpoint?: (url: string) => boolean;
	remoteConfig?: RemoteConfig;
	logger?: Logger;
	requestResponse?: ApiResponse;
	getExtension?: Client["getExtension"];
}

export class InMemoryKeyValueStore implements KeyValueStore {
	readonly values = new Map<string, unknown>();

	initialize(): void {}

	get<T = unknown>(key: string): T | undefined;
	get<T extends object>(keys: readonly (keyof T & string)[]): Partial<T>;
	get(keyOrKeys: string | readonly string[]): unknown {
		if (typeof keyOrKeys === "string") {
			return this.values.get(keyOrKeys);
		}
		const values: Record<string, unknown> = {};
		for (const key of keyOrKeys) {
			const value = this.values.get(key);
			if (value !== undefined) {
				values[key] = value;
			}
		}
		return values;
	}

	set(key: string, value: unknown): void;
	set(values: Record<string, unknown>): void;
	set(keyOrValues: string | Record<string, unknown>, value?: unknown): void {
		if (typeof keyOrValues === "string") {
			this.values.set(keyOrValues, value);
		} else {
			for (const [key, entry] of Object.entries(keyOrValues)) {
				this.values.set(key, entry);
			}
		}
	}

	remove(keyOrKeys: string | readonly string[]): void {
		if (typeof keyOrKeys === "string") {
			this.values.delete(keyOrKeys);
		} else {
			for (const key of keyOrKeys) {
				this.values.delete(key);
			}
		}
	}
}

const noopLogger: Logger = {
	info() {},
	warn() {},
	error() {},
	debug() {},
	critical() {},
	createLogger() {
		return noopLogger;
	},
};

export class TestClient implements BrowserClient {
	readonly projectToken: string;
	readonly capturedEvents: TestCapturedEvent[] = [];
	readonly sentRequests: TestSentRequest[] = [];
	kv: KeyValueStore = new InMemoryKeyValueStore();
	readonly logger: Logger;
	readonly getExtension: Client["getExtension"];

	distinctId: string;
	anonymousId: string;
	deviceId: string | undefined;
	library = { name: "plovent-test", version: "0.0.0" };
	initialPersonProperties: Record<string, unknown> = {};
	groups: Record<string, string>;
	session: SessionContext;
	canCapture: boolean;
	persistent: boolean;
	cookieless: boolean;
	returning: boolean | undefined = undefined;
	isIngestionEndpoint: (url: string) => boolean;

	private _remoteConfigResult: RemoteConfigResult | undefined;
	private _requestResponse: ApiResponse;
	private _dynamicEventPropertyProducers: Array<
		(context: EventPropertyContext) => Record<string, unknown>
	> = [];
	private _eventPublisher = new Publisher<CapturedEventInfo>();
	private _remoteConfigPublisher = new Publisher<RemoteConfigResult>();
	private _identifyPublisher = new Publisher<IdentifyInfo>();
	private _groupPublisher = new Publisher<GroupInfo>();
	private _resetPublisher = new Publisher<void>();
	private _consentPublisher = new Publisher<ConsentChange>();

	readonly onConsentChange = this._consentPublisher.listener;
	readonly onEvent = this._eventPublisher.listener;
	readonly onIdentify = this._identifyPublisher.listener;
	readonly onGroup = this._groupPublisher.listener;
	readonly onReset = this._resetPublisher.listener;
	readonly onRemoteConfig: Client["onRemoteConfig"] = (handler) => {
		const subscription = this._remoteConfigPublisher.listener(handler);
		if (this._remoteConfigResult) {
			handler(this._remoteConfigResult);
		}
		return subscription;
	};

	constructor(options: TestClientOptions = {}) {
		this.projectToken = options.projectToken ?? "test-project-token";
		this.distinctId = options.distinctId ?? "test-distinct-id";
		this.anonymousId = options.anonymousId ?? "test-anonymous-id";
		this.deviceId = this.anonymousId;
		this.groups = options.groups ?? {};
		this.session = options.session ?? {
			sessionId: "test-session-id",
			windowId: "test-window-id",
			sessionStartTimestamp: 0,
		};
		this.canCapture = options.canCapture ?? true;
		this.persistent = options.persistent ?? true;
		this.cookieless = options.cookieless ?? false;
		this.isIngestionEndpoint = options.isIngestionEndpoint ?? (() => false);
		this._remoteConfigResult = options.remoteConfig
			? { ok: true, config: options.remoteConfig }
			: undefined;
		this.logger = options.logger ?? noopLogger;
		this._requestResponse = options.requestResponse ?? { statusCode: 200 };
		this.getExtension = options.getExtension ?? (() => undefined);
	}

	capture(event: string, properties?: Properties | null, options?: CaptureOptions): void {
		const context: EventPropertyContext = {
			event,
			uuid: "test-uuid",
			timestamp: new Date(0),
			sessionId: this.session.sessionId,
			windowId: this.session.windowId,
		};
		const dynamicProperties: Record<string, unknown> = {};
		for (const producer of this._dynamicEventPropertyProducers) {
			Object.assign(dynamicProperties, producer(context));
		}
		const finalProperties = { ...dynamicProperties, ...(properties ?? {}) };

		this.capturedEvents.push({ event, properties: finalProperties, options });
		this._eventPublisher.publish({ event, properties: finalProperties });
	}

	registerDynamicEventProperties(
		producer: (context: EventPropertyContext) => Record<string, unknown>,
	): Disposable {
		this._dynamicEventPropertyProducers.push(producer);

		return createDisposable(() => {
			const index = this._dynamicEventPropertyProducers.indexOf(producer);
			if (index !== -1) {
				this._dynamicEventPropertyProducers.splice(index, 1);
			}
		});
	}

	async sendRequest(path: string, init?: SendRequestInit): Promise<ApiResponse> {
		this.sentRequests.push({ path, init });
		return this._requestResponse;
	}

	setRemoteConfig(remoteConfig: RemoteConfig): void {
		this.setRemoteConfigResult({ ok: true, config: remoteConfig });
	}

	setRemoteConfigResult(result: RemoteConfigResult): void {
		this._remoteConfigResult = result;
		this._remoteConfigPublisher.publish(result);
	}

	publishIdentify(info: IdentifyInfo): void {
		this._identifyPublisher.publish(info);
	}

	publishGroup(info: GroupInfo): void {
		this._groupPublisher.publish(info);
	}

	publishReset(): void {
		this._resetPublisher.publish(undefined);
	}

	/**
	 * Consent changes: capture allowed or not, as the client's own
	 * `onConsentChange` says, and with consent handling whether capture is now
	 * cookieless, and whether what was kept is to be forgotten.
	 */
	publishConsent(
		canCapture: boolean,
		change: { readonly cookieless?: boolean; readonly forget?: boolean } = {},
	): void {
		this.canCapture = canCapture;
		if (change.cookieless !== undefined) {
			this.cookieless = change.cookieless;
			this.persistent = !change.cookieless;
		}
		this._consentPublisher.publish({ canCapture, ...change });
	}

	dispose(): void {
		this._eventPublisher.dispose();
		this._remoteConfigPublisher.dispose();
		this._identifyPublisher.dispose();
		this._groupPublisher.dispose();
		this._resetPublisher.dispose();
		this._consentPublisher.dispose();
		this._dynamicEventPropertyProducers = [];
	}
}

export function createTestClient(options: TestClientOptions = {}): TestClient {
	return new TestClient(options);
}
