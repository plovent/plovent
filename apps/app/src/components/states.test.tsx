/**
 * A card that failed is asked again once the address changes, as going to
 * another project does, not only from Try again: a dashboard another project
 * holds opens once that project is chosen.
 */

import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";

import { renderApp, settle } from "../lib/stand-in.tsx";

afterEach(() => {
	document.body.replaceChildren();
	vi.unstubAllGlobals();
});

test("a failed card is asked again when the address changes", async () => {
	// Not there when first asked, as when the dashboard is another project's.
	let asked = 0;
	const app = await renderApp("/dashboards/7", (sent) =>
		sent.path.startsWith("/dashboards/7") && asked++ > 0
			? Response.json({ id: 7, name: "Over there", description: "", tiles: [], filters: {} })
			: undefined,
	);
	expect(app.host.textContent).toContain("Not here");
	await act(() =>
		app.router.navigate({ to: "/dashboards/$id", params: { id: "7" }, search: { range: "30d" } }),
	);
	await settle();
	expect(app.host.textContent).toContain("Over there");
	app.unmount();
});
