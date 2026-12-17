// @vitest-environment jsdom
/**
 * The provider and hooks: the client given to the app's components, Expo
 * Router's screens captured as the path changes, and flags and consent
 * read again as they change.
 */

import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { FlagValue, JsonType, Plovent } from "./client.ts";
import { type PloventConsent, UNKNOWN_CONSENT } from "./consent.ts";
import {
	PloventProvider,
	useConsent,
	useFeatureFlag,
	useFeatureFlagEnabled,
	useFeatureFlagPayload,
	usePlovent,
} from "./react.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const recording = () => {
	const screens: string[] = [];
	const client = {
		screen: (name: string) => void screens.push(name),
		capturesPages: false,
	} as unknown as Plovent;
	return { client, screens };
};

let unmount: (() => void) | undefined;
afterEach(() => {
	act(() => unmount?.());
	unmount = undefined;
});

const render = (element: React.ReactNode) => {
	const root = createRoot(document.createElement("div"));
	act(() => root.render(element));
	unmount = () => root.unmount();
};

describe("PloventProvider", () => {
	it("gives the client to usePlovent()", () => {
		const { client } = recording();
		let given: Plovent | undefined;
		const Reads = () => {
			given = usePlovent();
			return null;
		};
		render(
			<PloventProvider client={client}>
				<Reads />
			</PloventProvider>,
		);
		expect(given).toBe(client);
		const Outside = () => {
			usePlovent();
			return null;
		};
		expect(() => render(<Outside />)).toThrow("outside a <PloventProvider>");
	});

	it("captures Expo Router's screens, once a path, unless told not to or on the web", () => {
		const { client, screens } = recording();
		let navigate: (path: string) => void = () => {};
		let pathname = "/";
		const router = { usePathname: () => pathname };
		const App = () => {
			const [path, setPath] = useState("/");
			pathname = path;
			navigate = setPath;
			return (
				<PloventProvider client={client} router={router}>
					{path}
				</PloventProvider>
			);
		};
		render(<App />);
		act(() => navigate("/settings"));
		act(() => navigate("/settings"));
		act(() => navigate("/"));
		expect(screens).toEqual(["/", "/settings", "/"]);
		const quiet = recording();
		act(() => unmount?.());
		render(<PloventProvider client={quiet.client} router={router} screens={false} />);
		expect(quiet.screens).toEqual([]);
		// On the web the client captures the pages it is shown itself.
		const web = recording();
		act(() => unmount?.());
		render(<PloventProvider client={{ ...web.client, capturesPages: true }} router={router} />);
		expect(web.screens).toEqual([]);
	});
});

describe("the flag hooks", () => {
	it("read a flag, and again each time the flags change", () => {
		let flags: Record<string, FlagValue> = {};
		const payloads: Record<string, JsonType> = { checkout: { colour: "orange" } };
		const listeners = new Set<(all: Record<string, FlagValue>) => void>();
		const read: string[] = [];
		const client = {
			getFeatureFlag: (key: string) => (read.push(key), flags[key]),
			isFeatureEnabled: (key: string) =>
				key in flags ? flags[key] !== false && flags[key] !== null : undefined,
			getFeatureFlagPayload: (key: string) => (key in flags ? payloads[key] : undefined),
			onFeatureFlags(callback: (all: Record<string, FlagValue>) => void) {
				listeners.add(callback);
				return () => listeners.delete(callback);
			},
		} as unknown as Plovent;
		const change = (next: Record<string, FlagValue>) =>
			act(() => {
				flags = next;
				for (const listener of listeners) listener(flags);
			});
		const seen: Array<[unknown, unknown, unknown]> = [];
		const Reads = () => {
			seen.push([
				useFeatureFlag("checkout"),
				useFeatureFlagEnabled("checkout"),
				useFeatureFlagPayload("checkout"),
			]);
			return null;
		};
		render(
			<PloventProvider client={client} screens={false}>
				<Reads />
			</PloventProvider>,
		);
		expect(seen.at(-1)).toEqual([undefined, undefined, undefined]);
		change({ checkout: "test" });
		expect(seen.at(-1)).toEqual(["test", true, { colour: "orange" }]);
		change({ checkout: false });
		expect(seen.at(-1)).toEqual([false, false, { colour: "orange" }]);
		expect(listeners.size).toBe(3);
		act(() => unmount?.());
		unmount = undefined;
		expect(listeners.size).toBe(0);
		expect(read.every((key) => key === "checkout")).toBe(true);
	});
});

describe("useConsent", () => {
	it("reads the consent, again once the client is ready and each time it changes", async () => {
		let consent: PloventConsent = UNKNOWN_CONSENT;
		const listeners = new Set<(next: PloventConsent) => void>();
		let ready: () => void = () => {};
		const client = {
			ready: () => new Promise<void>((resolve) => (ready = resolve)),
			getConsent: () => consent,
			onConsent(listener: (next: PloventConsent) => void) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			},
			capturesPages: false,
		} as unknown as Plovent;
		const seen: PloventConsent[] = [];
		const Reads = () => {
			seen.push(useConsent());
			return null;
		};
		render(
			<PloventProvider client={client} screens={false}>
				<Reads />
			</PloventProvider>,
		);
		expect(seen.at(-1)).toEqual(UNKNOWN_CONSENT);
		const asking: PloventConsent = {
			choice: "pending",
			required: true,
			country: "DE",
			ask: true,
			mode: "launch",
		};
		consent = asking;
		await act(async () => ready());
		expect(seen.at(-1)).toEqual(asking);
		const granted: PloventConsent = { ...asking, choice: "granted", ask: false, mode: "full" };
		act(() => {
			for (const listener of listeners) listener(granted);
		});
		expect(seen.at(-1)).toEqual(granted);
		act(() => unmount?.());
		unmount = undefined;
		expect(listeners.size).toBe(0);
	});
});
