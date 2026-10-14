/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/tests/helpers.ts.
 */

import type { BrowserFetch, StorageLike } from "./support/core.ts";

export class MemoryStorage implements StorageLike {
	readonly values = new Map<string, string>();

	getItem(key: string): string | null {
		return this.values.get(key) ?? null;
	}

	setItem(key: string, value: string): void {
		this.values.set(key, value);
	}

	removeItem(key: string): void {
		this.values.delete(key);
	}
}

export interface SentRequest {
	url: URL;
	init: RequestInit;
	body: Record<string, unknown> | undefined;
}

export const createFetch =
	(requests: SentRequest[], status = 200): BrowserFetch =>
	async (input, init = {}) => {
		const body =
			typeof init.body === "string"
				? (JSON.parse(init.body) as Record<string, unknown>)
				: undefined;
		requests.push({ url: new URL(String(input)), init, body });
		return new Response("{}", { status, headers: { "Content-Type": "application/json" } });
	};
