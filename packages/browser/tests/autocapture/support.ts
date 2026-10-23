/*
 * What posthog-js's autocapture tests build on, for their port here: a stand-in
 * for posthog-js's instance (`createPosthogInstance`), as far as those tests
 * read one, around Plovent's extension client (../support/test-client.ts).
 *
 * Ported in part from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: posthog-js
 * packages/browser/src/__tests__/helpers/posthog-instance.ts and
 * mouse-event.ts, and packages/browser/src/browser-autocapture.ts
 * (`BrowserAutocaptureConfigSource`), which reads the instance's config as
 * the extension's.
 *
 * An event the extension captures goes to the client, then to the
 * instance's `before_send`, as posthog-js's do. The instance starts with
 * posthog-js's test defaults: autocapture on, `rageclick: true`, remote
 * config saying `autocapture_opt_out: false`, and the deprecated `$elements`
 * sent beside the chain, as posthog-js sends them until remote config asks for
 * the chain alone (Plovent's extension sends the chain alone from the start).
 */

import {
	type AutocaptureConfig,
	type AutocaptureConfigSource,
	DomAutocapture,
} from "../../src/autocapture/capture.ts";
import type { RemoteConfig, RemoteConfigResult } from "../../src/common/index.ts";
import { InMemoryKeyValueStore, TestClient } from "../support/test-client.ts";

/** posthog-js's config, as loosely as its tests use it. */
export type PostHogConfig = Record<string, any>;
/** posthog-js's remote config response, as its tests cast it. */
export type FlagsResponse = any;

export interface PostHogLike {
	config: PostHogConfig;
	persistence: {
		readonly props: Record<string, unknown>;
		register(props: Record<string, unknown>): void;
		unregister(key: string): void;
		get_property(key: string): unknown;
	};
	autocapture?: DomAutocapture | undefined;
	client: TestClient;
	capture(event: string, properties?: Record<string, unknown> | null, options?: unknown): void;
	set_config(config: PostHogConfig): void;
	_shouldDisableFlags(): boolean;
	_onRemoteConfig(result: RemoteConfigResult): void;
	shutdown(): Promise<void>;
}

const isObject = (x: unknown): x is Record<string, any> => x === Object(x) && !Array.isArray(x);

/** posthog-js's `BrowserAutocaptureConfigSource`: the instance's config, as autocapture reads it. */
export class BrowserAutocaptureConfigSource implements AutocaptureConfigSource {
	constructor(private readonly _instance: PostHogLike) {}

	refresh(target: AutocaptureConfig): void {
		const config = this._instance.config;
		const autocapture = isObject(config.autocapture) ? config.autocapture : undefined;

		target.enabled = !!config.autocapture;
		target.rageclick = config.rageclick;
		target.maskAllElementAttributes = config.mask_all_element_attributes;
		target.maskAllText = config.mask_all_text;
		target.disableCaptureUrlHashes = config.disable_capture_url_hashes;
		target.getCurrentUrl = config.get_current_url;
		target.remoteRequestsDisabled = this._instance._shouldDisableFlags();
		target.url_allowlist = autocapture?.url_allowlist;
		target.url_ignorelist = autocapture?.url_ignorelist;
		target.dom_event_allowlist = autocapture?.dom_event_allowlist;
		target.element_allowlist = autocapture?.element_allowlist;
		target.css_selector_allowlist = autocapture?.css_selector_allowlist;
		target.css_selector_ignorelist = autocapture?.css_selector_ignorelist;
		target.element_attribute_ignorelist = autocapture?.element_attribute_ignorelist;
		target.capture_copied_text = autocapture?.capture_copied_text;
	}
}

/** posthog-js's compatibility wrapper: the extension, reading an instance's config. */
export class BrowserAutocapture extends DomAutocapture {
	constructor(readonly instance: PostHogLike) {
		super(new BrowserAutocaptureConfigSource(instance));
	}
}

export function makeMouseEvent(partialEvent: Partial<MouseEvent>): MouseEvent {
	return { type: "click", timeStamp: Date.now(), ...partialEvent } as unknown as MouseEvent;
}

export const uuidv7 = (): string => crypto.randomUUID();

export const isUndefined = (x: unknown): x is undefined => x === undefined;

export function createRemoteConfig(overrides: Partial<RemoteConfig> = {}): RemoteConfig {
	return {
		supportedCompression: [],
		...overrides,
	};
}

/** An instance with autocapture set up, as posthog-js's tests make one. */
export async function createPosthogInstance(
	_token: string = uuidv7(),
	config: PostHogConfig = {},
	remoteConfig: Partial<RemoteConfig> = {},
): Promise<PostHogLike> {
	const client = new TestClient({
		remoteConfig: createRemoteConfig({ autocapture_opt_out: false, ...remoteConfig }),
	});
	const kv = client.kv as InMemoryKeyValueStore;
	const posthog: PostHogLike = {
		config: {
			api_host: "http://localhost",
			autocapture: true,
			rageclick: true,
			mask_all_element_attributes: false,
			mask_all_text: false,
			disable_capture_url_hashes: false,
			before_send: () => null,
			...config,
		},
		persistence: {
			get props() {
				return Object.fromEntries(kv.values);
			},
			register(props) {
				kv.set(props);
			},
			unregister(key) {
				kv.remove(key);
			},
			get_property(key) {
				return kv.get(key);
			},
		},
		client,
		capture(event, properties, options) {
			TestClient.prototype.capture.call(client, event, properties, options as any);
			const captured = client.capturedEvents[client.capturedEvents.length - 1]!;
			posthog.config.before_send?.({ event: captured.event, properties: captured.properties });
		},
		set_config(next) {
			Object.assign(posthog.config, next);
		},
		_shouldDisableFlags() {
			return posthog.config.advanced_disable_flags === true;
		},
		_onRemoteConfig(result) {
			client.setRemoteConfigResult(result);
		},
		async shutdown() {
			posthog.autocapture?.dispose();
			client.dispose();
		},
	};
	// what the extension captures goes through the instance, so a test can spy on it
	client.capture = (event, properties, options) => posthog.capture(event, properties, options);
	const autocapture = new BrowserAutocapture(posthog);
	// posthog-js's default until remote config asks for the chain alone, which its tests read
	autocapture._elementsChainAsString = false;
	try {
		autocapture.setup(client);
		posthog.autocapture = autocapture;
	} catch {
		// an invalid URL pattern: posthog-js leaves autocapture off
		autocapture.dispose();
		posthog.autocapture = autocapture;
	}
	return posthog;
}
