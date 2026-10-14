/*
 * The per-tab properties posthog-js keeps in its session persistence
 * (sessionStorage: this tab, until it closes) and sends with every event: the
 * campaign parameters of the last URL that had any, the search engine and
 * keyword of a search-engine referrer, and the tab's first referrer.
 *
 * Ported from PostHog (Apache-2.0, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75: posthog-js
 * packages/browser/src/posthog-persistence.ts (`update_campaign_params`,
 * `update_search_keyword`, `update_referrer_info`) and the calls to them at
 * the start of `capture()` in posthog-core.ts.
 *
 * Changed for plovent: the tab's storage can change as consent does
 * (`setStorage`): none while capture is cookieless, as posthog-js's session
 * persistence is disabled then, and the tab's own again on a yes.
 */

import type { StorageLike } from "../types.ts";
import { getCampaignParams, getReferrerInfo, getSearchInfo } from "./event-properties.ts";
import { globals } from "./globals.ts";
import { isObject, stripEmptyProperties } from "./helpers.ts";

export interface TabSessionOptions {
	saveCampaignParams: boolean;
	saveReferrer: boolean;
	customCampaignParams?: string[] | undefined;
	maskPersonalDataProperties?: boolean | undefined;
	customPersonalDataProperties?: string[] | undefined;
	/** Read campaign parameters kept in cookies (LinkedIn's `li_fat_id`). Default true. */
	readCookies?: boolean | undefined;
}

export class TabSession {
	private _props: Record<string, unknown> = {};
	private _loaded = false;
	// In memory, as in posthog-js: each page load looks at its URL once.
	private _campaignParamsUrl: string | undefined;

	constructor(
		private _storage: StorageLike | undefined,
		private readonly _key: string,
	) {}

	/**
	 * Keeps the tab's properties in `storage` from now on, or in memory. What
	 * the tab keeps there is read back on the next event, and the current
	 * page's campaign parameters registered over it again.
	 */
	setStorage(storage: StorageLike | undefined): void {
		if (storage === this._storage) {
			return;
		}
		this._storage = storage;
		if (storage) {
			this._loaded = false;
			this._campaignParamsUrl = undefined;
		}
	}

	/**
	 * Forgets what the tab kept, in memory and in `storage`, which it may no
	 * longer keep, as posthog-js clears its session persistence on a no. The
	 * current page's campaign parameters are registered again on the next event.
	 */
	forget(storage: StorageLike | undefined): void {
		this._props = {};
		this._loaded = true;
		this._campaignParamsUrl = undefined;
		try {
			storage?.removeItem(this._key);
		} catch {
			// What cannot be removed dies with the tab.
		}
	}

	/** What `capture()` does to posthog-js's session persistence before building an event. */
	update(options: TabSessionOptions): void {
		this._load();
		this._register(getSearchInfo());
		if (options.saveCampaignParams) {
			this._updateCampaignParams(options);
		}
		if (options.saveReferrer) {
			this._registerOnce(getReferrerInfo());
		}
	}

	properties(): Record<string, unknown> {
		this._load();
		return { ...this._props };
	}

	clear(): void {
		this._props = {};
		this._loaded = true;
		try {
			this._storage?.removeItem(this._key);
		} catch {
			// The in-memory copy is already clear.
		}
	}

	private _updateCampaignParams(options: TabSessionOptions): void {
		const currentUrl = globals.document?.URL;
		if (currentUrl === this._campaignParamsUrl) {
			return;
		}
		const campaignParams = getCampaignParams(
			options.customCampaignParams,
			options.maskPersonalDataProperties,
			options.customPersonalDataProperties,
			options.readCookies ?? true,
		);
		if (Object.keys(stripEmptyProperties(campaignParams)).length > 0) {
			this._register(campaignParams);
		}
		this._campaignParamsUrl = currentUrl;
	}

	private _register(props: Record<string, unknown>): void {
		if (Object.keys(props).length === 0) {
			return;
		}
		Object.assign(this._props, props);
		this._save();
	}

	private _registerOnce(props: Record<string, unknown>): void {
		let changed = false;
		for (const [key, value] of Object.entries(props)) {
			if (!(key in this._props)) {
				this._props[key] = value;
				changed = true;
			}
		}
		if (changed) {
			this._save();
		}
	}

	private _load(): void {
		if (this._loaded) {
			return;
		}
		this._loaded = true;
		try {
			const stored = this._storage?.getItem(this._key);
			const parsed: unknown = stored ? JSON.parse(stored) : undefined;
			if (isObject(parsed)) {
				this._props = { ...parsed };
			}
		} catch {
			// Unreadable storage starts the tab afresh.
		}
	}

	private _save(): void {
		try {
			this._storage?.setItem(this._key, JSON.stringify(this._props));
		} catch {
			// The in-memory copy still serves this page.
		}
	}
}
