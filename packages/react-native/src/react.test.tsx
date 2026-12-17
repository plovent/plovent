// @vitest-environment jsdom
/**
 * The provider and hook: the client given to the app's components, and
 * Expo Router's screens captured as the path changes.
 */

import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it } from "vitest";
import type { Plovent } from "./client.ts";
import { PloventProvider, usePlovent } from "./react.tsx";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const recording = () => {
	const screens: string[] = [];
	const client = { screen: (name: string) => void screens.push(name) } as unknown as Plovent;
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

	it("captures Expo Router's screens, once a path, unless told not to", () => {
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
	});
});
