/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * dea3a53a4094c7bef72ab60f0e365a68000dfd75:
 * posthog-js packages/browser-next/src/logger.ts.
 */

import type { Client } from "./common/index.ts";

type Logger = Client["logger"];
type ConsoleLevel = "debug" | "log" | "warn" | "error";

export const createLogger = (prefix: string, enabled: boolean): Logger => {
	const write = (level: ConsoleLevel, args: unknown[]): void => {
		if (!enabled) {
			return;
		}

		try {
			globalThis.console?.[level]?.(prefix, ...args);
		} catch {
			// Logging must not affect the host application.
		}
	};

	return {
		debug: (...args: unknown[]) => write("debug", args),
		info: (...args: unknown[]) => write("log", args),
		warn: (...args: unknown[]) => write("warn", args),
		error: (...args: unknown[]) => write("error", args),
		critical: (...args: unknown[]) => write("error", args),
		createLogger: (childPrefix: string) => createLogger(`${prefix} ${childPrefix}`, enabled),
	};
};
