/**
 * The Forms page in the app's router, against a stand-in of the API: each
 * form with where it's posted, what people wrote field by field, kept to
 * one form; and only the counts where the role doesn't read what's written.
 */

import { act } from "react";
import { afterEach, expect, test, vi } from "vitest";

import { button, click, renderApp, type Sent, type as typeIn, until } from "../../lib/stand-in.tsx";

const form = (id: string, name: string) => ({
	id,
	name,
	enabled: id !== "old",
	action: `/_p/f/${id}`,
	turnstile: "auto",
	agents: "signed",
	retention_days: 90,
	redirect: null,
	fields: ["name", "email"],
	layout: null,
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

test("builds a form of blocks, then gives the HTML that puts it on the site", async () => {
	const made: ReturnType<typeof form>[] = [];
	const app = await renderApp("/forms", (sent) => {
		if (sent.path === "/forms" && sent.method === "POST") {
			made.push({ ...form("contact-us", "Contact us"), fields: ["name", "email", "message"] });
			return Response.json(made[0], { status: 201 });
		}
		if (sent.path === "/forms") return Response.json({ results: made, encryption: true });
		return sent.path.startsWith("/forms/submissions")
			? Response.json({ results: [], next: null })
			: undefined;
	});
	unmount = app.unmount;
	await until(() => app.host.textContent.includes("No forms yet"));
	await click(button("Make a form"));
	expect(button("Make the form").disabled).toBe(true);
	const name = app.host.querySelector<HTMLInputElement>('input[placeholder="Contact"]');
	if (!name) throw new Error("no name field");
	typeIn(name, "Contact us");
	expect(app.host.textContent).toContain("/_p/f/contact-us");
	// A block pressed is added at the end; its label is typed over, its place changed by the keys.
	await click(button("Add Dropdown"));
	const label = app.host.querySelector<HTMLInputElement>('input[maxlength="500"]');
	if (!label) throw new Error("no label field");
	expect(document.activeElement).toBe(label);
	typeIn(label, "Size");
	await click(button("Done"));
	const order = () =>
		[...app.host.querySelectorAll("[data-row]")].map(
			(one) => one.querySelector("[aria-label^=Edit]")?.getAttribute("aria-label") ?? "",
		);
	const handle = button("Move Size: drag it, or use the up and down arrow keys");
	await act(async () =>
		handle.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })),
	);
	expect(order()).toEqual(["Edit Name", "Edit Email", "Edit Size", "Edit Message"]);
	expect(document.activeElement).toBe(handle);
	// One deleted can be put back.
	await click(button("Edit Name"));
	await click(button("Delete Name"));
	expect(order()).toHaveLength(3);
	await click(button("Undo"));
	expect(order()[0]).toBe("Edit Name");
	await click(button("Make the form"));
	await until(() => app.host.textContent.includes("on your site"));
	expect(app.sent.find((sent) => sent.method === "POST")?.body).toMatchObject({
		id: "contact-us",
		name: "Contact us",
		fields: ["name", "email", "size", "message"],
		layout: {
			button: "Send",
			blocks: [
				{ type: "text", name: "name" },
				{ type: "email", name: "email", required: true },
				{ type: "select", name: "size", options: ["First choice", "Second choice"] },
				{ type: "textarea", name: "message" },
			],
		},
		redirect: null,
		retention_days: 90,
		agents: "signed",
		turnstile: "auto",
	});
	expect(app.host.querySelector("pre")?.textContent).toContain('action="/_p/f/contact-us"');
});

test.each([
	{ turnstile: "required" },
	{ turnstile: "auto", turnstile_seen_at: "2026-12-01T00:00:00Z" },
])("requires a site key for protected HTML %o", async (protection) => {
	const app = await renderApp("/forms", (sent) =>
		sent.path === "/forms"
			? Response.json({
					results: [{ ...form("contact", "Contact"), ...protection }],
					encryption: true,
				})
			: answer(true)(sent),
	);
	unmount = app.unmount;
	await until(() => app.host.textContent.includes("Get the HTML"));
	await click(button("HTML for Contact"));
	const key = app.host.querySelector<HTMLInputElement>('input[placeholder="Site key"]');
	if (!key) throw new Error("missing site key");
	expect(app.host.querySelector("pre")).toBeNull();
	typeIn(key, "public-key");
	expect(app.host.querySelector("pre")?.textContent).toContain('data-sitekey="public-key"');
});
test("turns a form off from its row", async () => {
	const app = await renderApp("/forms", (sent) =>
		sent.method === "PATCH" ? Response.json(form("contact", "Contact")) : answer(true)(sent),
	);
	unmount = app.unmount;
	await until(() => app.host.textContent.includes("Hello there"));
	await click(button("Turn off Contact"));
	expect(app.sent.find((sent) => sent.method === "PATCH")).toMatchObject({
		path: "/forms/contact",
		body: { enabled: false },
	});
});
