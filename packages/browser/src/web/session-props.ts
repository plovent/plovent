/*
 * Ported from PostHog (Apache-2.0, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser/src/session-props.ts.
 *
 * Session-level attribution: the entry URL and referrer of each session,
 * stored for as long as the session lasts, from which every event gets its
 * `$session_entry_*` properties.
 *
 * Changed for plovent: only the current storage format is read. The
 * legacy format posthog-js still reads (`initialPathName`, `referringDomain`
 * and five UTM fields) was never written by this client.
 */

import { getPersonInfo, getPersonPropsFromInfo } from "./event-properties.ts";
import { each, stripEmptyProperties, stripLeadingDollar } from "./helpers.ts";
import type { SessionIdChangedCallback } from "./page-view.ts";

export const CLIENT_SESSION_PROPS = "$client_session_props";

interface SessionSourceProps {
	r: string; // Referring host
	u: string | undefined; // full URL
}

interface StoredSessionSourceProps {
	sessionId: string;
	props: SessionSourceProps;
}

/** What the session props manager reads from its client. */
export interface SessionPropsHost {
	config: {
		mask_personal_data_properties?: boolean | undefined;
		custom_personal_data_properties?: string[] | undefined;
		disable_capture_url_hashes?: boolean | undefined;
	};
}

/** Where session props are kept: posthog-js's persistence, or the client's key-value store here. */
export interface SessionPropsPersistence {
	readonly props: Record<string, any>;
	register(props: Record<string, any>): void;
}

const generateSessionSourceParams = (instance?: SessionPropsHost): SessionSourceProps =>
	getPersonInfo(
		instance?.config.mask_personal_data_properties,
		instance?.config.custom_personal_data_properties,
		instance?.config.disable_capture_url_hashes,
	);

export class SessionPropsManager {
	private readonly _instance: SessionPropsHost;
	private readonly _persistence: SessionPropsPersistence;
	private readonly _sessionSourceParamGenerator: (
		instance?: SessionPropsHost,
	) => SessionSourceProps;

	constructor(
		instance: SessionPropsHost,
		sessionIdManager: { onSessionId(callback: SessionIdChangedCallback): () => void },
		persistence: SessionPropsPersistence,
		sessionSourceParamGenerator?: (instance?: SessionPropsHost) => SessionSourceProps,
	) {
		this._instance = instance;
		this._persistence = persistence;
		this._sessionSourceParamGenerator = sessionSourceParamGenerator || generateSessionSourceParams;

		sessionIdManager.onSessionId(this._onSessionIdCallback);
	}

	_getStored(): StoredSessionSourceProps | undefined {
		return this._persistence.props[CLIENT_SESSION_PROPS];
	}

	_onSessionIdCallback = (sessionId: string) => {
		const stored = this._getStored();
		if (stored && stored.sessionId === sessionId) {
			return;
		}

		const newProps: StoredSessionSourceProps = {
			sessionId,
			props: this._sessionSourceParamGenerator(this._instance),
		};
		this._persistence.register({ [CLIENT_SESSION_PROPS]: newProps });
	};

	getSetOnceProps(): Record<string, any> {
		const p = this._getStored()?.props;
		if (!p || !("r" in p)) {
			return {};
		}
		return getPersonPropsFromInfo(p, this._instance.config.disable_capture_url_hashes);
	}

	getSessionProps(): Record<string, any> {
		// it's the same props, but don't include null for unset properties, and add a prefix
		const p: Record<string, any> = {};
		each(stripEmptyProperties(this.getSetOnceProps()), (v, k) => {
			if (k === "$current_url") {
				// $session_entry_current_url would be a weird name, call it $session_entry_url instead
				k = "url";
			}
			p[`$session_entry_${stripLeadingDollar(k)}`] = v;
		});
		return p;
	}
}
