/**
 * The Forms page in the app's router, against a stand-in of the API: each
 * form with where it's posted, what people wrote field by field, kept to
 * one form; and only the counts where the role doesn't read what's written.
 */

import { afterEach, expect, test, vi } from "vitest";

import { renderApp, type Sent, until } from "../../lib/stand-in.tsx";

const form = (id: string, name: string) => ({
	id,
	name,
	enabled: id !== "old",
	action: `/_p/f/${id}`,
	turnstile: "auto",
	agents: "signed",
	retention_days: 90,
	submissions: { inbox: 1, spam: 0, agent: 0 },
});

const answer = (reads: boolean) => (sent: Sent) => {
	if (sent.path === "/forms")
		return Response.json({
			results: [form("contact", "Contact"), form("old", "Old one")],
			encryption: true,
		});
	if (sent.path.startsWith("/forms/submissions"))
		return reads
			? Response.json({
					results: [
						{
							id: "1",
							form: "contact",
							submitted_at: "2026-12-01T09:00:00Z",
							spam: null,
							agent: true,
							fields: ["message", "topics"],
							values: { message: "Hello there", topics: ["price", "size"] },
						},
					],
					next: null,
				})
			: Response.json({ error: { code: "forbidden", message: "No" } }, { status: 403 });
	return undefined;
};

let unmount: (() => void) | undefined;

afterEach(() => {
	unmount?.();
	vi.unstubAllGlobals();
});

test("lists each form and where it's posted, and lays out what people wrote", async () => {
	const app = await renderApp("/forms", answer(true));
	unmount = app.unmount;
	await until(() => app.host.textContent.includes("Hello there"));
	const text = app.host.textContent;
	expect(text).toContain("/_p/f/contact");
	expect(text).toContain("Old oneOff");
	expect(text).toContain("90 days");
	expect(text).toContain("price, size");
	expect(text).toContain("By an agent");
});

test("says what it takes to read them where the role reads only the counts", async () => {
	const app = await renderApp("/forms", answer(false));
	unmount = app.unmount;
	await until(() => app.host.textContent.includes("form_submission:read"));
	expect(app.host.textContent).toContain("Contact");
});
