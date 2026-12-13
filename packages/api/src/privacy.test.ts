/**
 * The privacy notice and the settings it is written from (API.md §5.46):
 * `GET /v0/privacy/notice`, public, by the project's token, in Markdown,
 * HTML and JSON, saying what the project and the deployment actually do;
 * and cookieless mode's and consent's settings, set through
 * `/v0/project/settings`.
 */

import { MemoryFlagStore, type StoredHogFunctionDoc } from "@plovent/flags";
import type { Product } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { type ApiEnv, type ApiOptions, handleApi } from "./api.ts";
import {
	NO_PRIVACY_FACTS,
	noticeHtml,
	type PrivacyFacts,
	type PrivacyNotice,
	privacyNotice,
} from "./privacy.ts";
import { settingsOf } from "./settings.ts";
import { MemoryTokenStore } from "./tokens.ts";

const ADMIN = "admin-secret-for-tests";
const ENV: ApiEnv = { ADMIN_TOKEN: ADMIN, PROJECT_ID: "shop", PROJECT_TOKEN: "phc_shop" };
const NOW = Date.parse("2026-10-14T12:00:00Z");

type Json = Record<string, unknown>;

const EVERYTHING: PrivacyFacts = {
	recordings: { retention: "90d", console_logs: true },
	heatmaps: true,
	dead_clicks: true,
	cookieless: true,
	pages_served: true,
	events_retention_days: null,
	heatmaps_retention_days: 90,
	location: "the EU (R2 location hint eeur)",
	controller: null,
	contact: null,
};

class FlagsWithDestinations extends MemoryFlagStore {
	override async listHogFunctions(): Promise<StoredHogFunctionDoc[]> {
		return [
			{ id: "1", enabled: true, deleted: false, updated_at: 0, type: "destination", name: "Slack" },
			{ id: "2", enabled: false, deleted: false, updated_at: 0, type: "destination", name: "Off" },
			{
				id: "3",
				enabled: true,
				deleted: false,
				updated_at: 0,
				type: "transformation",
				name: "Clean",
			},
		];
	}
}

function deployment(extra: Partial<ApiOptions> = {}, env: ApiEnv = ENV) {
	const flags = extra.flags ?? new MemoryFlagStore();
	const options: ApiOptions = { tokens: new MemoryTokenStore(), flags, now: () => NOW, ...extra };
	const call = async (path: string, init: RequestInit = {}) => {
		const response = await handleApi(new Request(`https://example.com${path}`, init), env, options);
		if (!response) throw new Error(`nothing answered ${path}`);
		return response;
	};
	const settings = async (body: Json) => {
		const answer = await call("/v0/project/settings", {
			method: "PATCH",
			headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
		return { status: answer.status, body: (await answer.json()) as Json };
	};
	const notice = async (query = "token=phc_shop&format=json") => {
		const answer = await call(`/v0/privacy/notice?${query}`);
		expect(answer.status).toBe(200);
		return (await answer.json()) as PrivacyNotice;
	};
	return { call, settings, notice, flags };
}

const text = (notice: PrivacyNotice) =>
	notice.sections.map((section) => section.paragraphs.join("\n")).join("\n");

describe("cookieless and consent settings", () => {
	it("are stateful, the default countries and an unknown country asked, until set", async () => {
		const { call } = deployment();
		const answer = await call("/v0/project/settings", {
			headers: { authorization: `Bearer ${ADMIN}` },
		});
		expect(await answer.json()).toMatchObject({
			cookieless_server_hash_mode: 2,
			consent_required: null,
			consent_required_unknown_country: true,
		});
	});

	it("are set, each on its own, and reset to the default list with null", async () => {
		const { settings } = deployment();
		expect((await settings({ cookieless_server_hash_mode: 1 })).body).toMatchObject({
			cookieless_server_hash_mode: 1,
			consent_required: null,
		});
		expect((await settings({ consent_required: ["BR", "CA", "BR"] })).body).toMatchObject({
			cookieless_server_hash_mode: 1,
			consent_required: ["BR", "CA"],
		});
		expect((await settings({ consent_required: true })).body.consent_required).toBe(true);
		expect((await settings({ consent_required: null })).body.consent_required).toBeNull();
		expect(
			(await settings({ consent_required_unknown_country: false })).body
				.consent_required_unknown_country,
		).toBe(false);
	});

	it("refuse a mode PostHog has not, and a country that is no code", async () => {
		const { settings } = deployment();
		const mode = await settings({ cookieless_server_hash_mode: 3 });
		expect(mode.status).toBe(400);
		expect(mode.body.attr).toBe("cookieless_server_hash_mode");
		const country = await settings({ consent_required: ["de"] });
		expect(country.status).toBe(400);
		expect(String(country.body.attr)).toMatch(/^consent_required/);
	});
});

describe("the privacy notice", () => {
	it("is public, by the project's token, cached, and fetchable from any page", async () => {
		const { call } = deployment();
		const answer = await call("/v0/privacy/notice?token=phc_shop&format=markdown");
		expect(answer.status).toBe(200);
		expect(answer.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
		expect(answer.headers.get("cache-control")).toBe("public, max-age=300");
		expect(answer.headers.get("access-control-allow-origin")).toBe("*");
		const markdown = await answer.text();
		expect(markdown.startsWith("# How this site measures its use\n")).toBe(true);
		for (const heading of [
			"## What is collected",
			"## Consent",
			"## The cookies",
			"## How long it is kept",
			"## Who processes it, and where",
			"## Erasure",
		]) {
			expect(markdown).toContain(heading);
		}
	});

	it("refuses a token no project has, and a format it does not write", async () => {
		const { call } = deployment();
		expect((await call("/v0/privacy/notice?token=phc_other")).status).toBe(404);
		expect((await call("/v0/privacy/notice?token=phc_shop&format=pdf")).status).toBe(400);
		// Without a token, the project the request names, else the default; JSON unless asked.
		const plain = await call("/v0/privacy/notice");
		expect(plain.status).toBe(200);
		expect(plain.headers.get("content-type")).toContain("application/json");
	});

	it("says only what a deployment with nothing on does", async () => {
		const { notice } = deployment();
		const answer = await notice();
		expect(answer.facts.collected).toEqual(["pageviews", "location", "clicks"]);
		expect(answer.facts.consent).toEqual({
			required_in: "default",
			countries: expect.arrayContaining(["DE", "GB", "CH", "NO"]),
			unknown_country_required: true,
			before_consent: "nothing",
			after_no: "nothing",
			pages_served: false,
			privacy_signal: "nothing",
			before_answer: "hash",
			strict_countries: [],
			strict_counting: "pages",
			hash_countries: [],
			cookie_countries: [],
		});
		expect(answer.facts.cookieless).toBeNull();
		expect(answer.facts.count_cookie).toBeNull();
		expect(answer.sections.map((section) => section.id)).toEqual([
			"collected",
			"consent",
			"cookie",
			"retention",
			"processor",
			"erasure",
		]);
		const said = text(answer);
		expect(said).toContain("Until you agree, nothing is collected.");
		expect(said).toContain("`plovent_phc_shop`");
		// Both cookies, and no sealed visit where nothing is counted without them.
		expect(said).toContain("`__ph_opt_in_out_phc_shop`** holds your answer");
		expect(answer.facts.consent_cookie).toMatchObject({
			name: "__ph_opt_in_out_phc_shop",
			set: "once the visitor answers",
		});
		expect(said).not.toContain("sealed");
		// Nobody named: the notice stands, and says what it lacks.
		expect(answer.facts.controller).toEqual({ name: null, contact: null, contact_kind: null });
		expect(answer.facts.missing).toEqual(["privacy_controller", "privacy_contact"]);
		expect(said).toContain("Ask the site to erase what it has of you.");
		expect(said).not.toContain("Recordings");
		expect(said).toContain("No one else receives it.");
		expect(said).toContain("where the site placed them");
	});

	it("says what a project with everything on collects, keeps, and sends on", async () => {
		const flags = new FlagsWithDestinations();
		const products = new Set<Product>(["surveys"]);
		const { settings, notice } = deployment({
			flags,
			privacy: EVERYTHING,
			products,
			destinations: {} as ApiOptions["destinations"],
			issues: {} as ApiOptions["issues"],
		});
		for (const change of [
			{
				autocapture_exceptions_opt_in: true,
				surveys_opt_in: true,
			},
			{
				capture_performance_opt_in: true,
				session_recording_masking_config: { maskAllInputs: true, blockSelector: ".private" },
			},
			{
				cookieless_server_hash_mode: 1,
				consent_required: ["BR", "CA"],
				consent_required_unknown_country: false,
			},
		]) {
			expect((await settings(change)).status).toBe(200);
		}
		const answer = await notice();
		expect(answer.facts.collected).toEqual([
			"pageviews",
			"location",
			"clicks",
			"dead_clicks",
			"heatmaps",
			"recordings",
			"errors",
			"surveys",
		]);
		expect(answer.facts.consent).toMatchObject({
			required_in: ["BR", "CA"],
			unknown_country_required: false,
			before_consent: "cookieless",
		});
		expect(answer.facts.cookieless).toEqual({ mode: "stateless", salt_deleted_after_hours: 108 });
		// Counted as PostHog's cookieless mode counts everyone, unless the project counts by country:
		// by the daily hash wherever they are, and kept whole.
		const counting = answer.sections.find(({ id }) => id === "cookieless")?.paragraphs.join("\n");
		expect(answer.facts.consent).toMatchObject({ before_answer: "hash", strict_countries: [] });
		expect(counting).toContain(
			"Before you agree, wherever you are, a visit is counted under a daily id",
		);
		expect(counting).toContain("with any campaign tags and ad click ids it carries");
		expect(counting).toContain("such as its screen size, language and time zone");
		expect(counting).toContain("Nothing is stored on your device to count it.");
		expect(counting).not.toContain("the page's address without its query");
		expect(counting).not.toContain("page by page");
		// By country: cut to what counting needs where visitors are asked; Germany, by default, page by page.
		expect((await settings({ consent_before_answer: "by_country" })).status).toBe(200);
		const byCountry = await notice();
		const cut = byCountry.sections.find(({ id }) => id === "cookieless")?.paragraphs.join("\n");
		expect(byCountry.facts.consent).toMatchObject({
			before_answer: "by_country",
			strict_countries: ["DE"],
		});
		expect(cut).toContain("the page's address without its query");
		expect(cut).toContain("In `DE`, visits before you agree are counted page by page");
		expect(cut).not.toContain("with any campaign tags and ad click ids it carries");
		expect((await settings({ consent_before_answer: "hash" })).status).toBe(200);
		const consent = answer.sections.find(({ id }) => id === "consent")?.paragraphs.join("\n");
		expect(consent).toContain("If you decline, nothing more is collected.");
		expect(consent).toContain(
			"Whatever you answer, the pages the site sends you are counted, by its own server or by Cloudflare, which serves it",
		);
		expect(consent).toContain(
			"A page you ask for that is not found is counted the same way, by its own server, with where the link to it was",
		);
		expect(answer.facts.consent).toMatchObject({ pages_served: true });
		expect(consent).toContain("If your browser sends Global Privacy Control, you are not asked");
		expect(consent).toContain("your visits are counted without cookies, as before you agree");
		expect(answer.facts.consent).toMatchObject({ privacy_signal: "cookieless" });
		// Taken as a no where visitors are asked, the project says so.
		expect((await settings({ consent_privacy_signal: "refuse" })).status).toBe(200);
		const refusing = await notice();
		expect(refusing.facts.consent).toMatchObject({ privacy_signal: "nothing_where_asked" });
		expect(refusing.sections.find(({ id }) => id === "consent")?.paragraphs.join("\n")).toContain(
			"where you would be asked, it is taken as declining, and nothing is collected; elsewhere, your visits are counted without cookies",
		);
		expect((await settings({ consent_privacy_signal: "count" })).status).toBe(200);
		expect(answer.facts.retention).toEqual([
			{ data: "events", days: null },
			{ data: "people", days: null },
			{ data: "recordings", days: 90 },
			{ data: "heatmaps", days: 90 },
			{ data: "cookieless_salts", days: 4.5 },
		]);
		expect(answer.facts.destinations).toEqual(["Slack"]);
		const said = text(answer);
		expect(said).toContain("Visitors from `BR` and `CA` are asked");
		expect(said).toContain("A visitor whose country cannot be told is not asked.");
		expect(said).toContain("All of a day's visits count as one.");
		expect(said).toContain("What you type into fields is masked, never recorded.");
		expect(said).toContain("What matches `.private` is left out.");
		expect(said).toContain("the timing of the page's network requests");
		expect(said).toContain("It is kept in the EU (R2 location hint eeur)");
		expect(said).toContain("sent on to **Slack**");
		expect(said).toContain("- **Recordings**: 90 days.");
		// Counted without cookies, a yes keeps the day's visit, sealed, in the identity cookie.
		expect(said).toContain(
			"that visit's daily id, sealed so that only the site's analytics can read it",
		);
	});

	it("says how long each thing is kept, and what deletes it, as the daily job and R2 do", async () => {
		const { notice } = deployment({
			privacy: { ...EVERYTHING, events_retention_days: 365, heatmaps_retention_days: 30 },
		});
		const answer = await notice();
		expect(answer.facts.retention).toEqual([
			{ data: "events", days: 365 },
			{ data: "people", days: null },
			{ data: "recordings", days: 90 },
			{ data: "heatmaps", days: 30 },
			{ data: "cookieless_salts", days: 4.5 },
		]);
		const kept = answer.sections.find((section) => section.id === "retention")?.paragraphs[0];
		expect(kept?.split("\n")).toEqual([
			"- **What you do on the site, as events**: 365 days. Once 365 whole days have passed since the day an event arrived, in UTC, a daily job deletes it, and the counts and summaries made from it; sooner if you ask for yours to be erased.",
			"- **The profile built from them**, the properties the site gave you and the ids you were known by: until the site deletes it, or you ask for it to be erased.",
			"- **Recordings**: 90 days. A recording leaves every list once 90 days have passed since the start of the day it began, in UTC. What it recorded is deleted 90 days after it was stored, and what was kept to find it — its summary and its console messages — by a daily job once 90 whole days have passed since the day it arrived.",
			"- **Where you pointed, clicked and scrolled**: 30 days. Once 30 whole days have passed since the day it arrived, in UTC, a daily job deletes it.",
			"- **The daily salts behind counting without cookies**: four and a half days from the start of their day, in UTC.",
		]);
		// Kept until deleted, where the deployment keeps events so; no heatmaps, no line of theirs.
		const keeping = await deployment({
			privacy: { ...EVERYTHING, heatmaps: false, recordings: null },
		}).notice();
		const said = text(keeping);
		expect(said).toContain(
			"- **What you do on the site, as events**: until the site deletes it, or you ask for yours to be erased.",
		);
		expect(said).not.toContain("Where you pointed");
		expect(keeping.facts.retention.map((entry) => entry.data)).toEqual([
			"events",
			"people",
			"cookieless_salts",
		]);
	});

	it("says when an erasure has left storage as this deployment keeps it, not eight days for every one", async () => {
		const erasureOf = async (privacy: PrivacyFacts) => {
			const answer = await deployment({ privacy }).notice();
			return {
				said: answer.sections.find((section) => section.id === "erasure")?.paragraphs ?? [],
				answer,
			};
		};
		// No backup, no queue, nothing recorded or mapped: the tables' eight days, of what it keeps.
		const plain = await erasureOf({ ...EVERYTHING, recordings: null, heatmaps: false });
		expect(plain.said[0]).toContain(
			"your profile and events leave every report at once, and storage within about 8 days.",
		);
		expect(plain.answer.facts.erasure).toEqual({
			storage_days: 8,
			backup_days: null,
			tombstone_days: null,
		});
		expect(text(plain.answer)).not.toContain("scrambled");
		expect(text(plain.answer)).not.toContain("backup");
		expect(text(plain.answer)).not.toContain("could not store");

		// A backup kept 21 days, and capture behind a queue whose dead batches are kept 28.
		const kept = await erasureOf({ ...EVERYTHING, backup_retention_days: 21, unstored_days: 46 });
		expect(kept.said[0]).toContain(
			"your profile, events, recordings and heatmap points leave every report at once, and storage within about 8 days; the backup copies the site keeps of its data, within about 30 days.",
		);
		expect(kept.said[1]).toBe(
			"An event of yours the site had been sent and not yet stored is dropped rather than stored; what was kept of it to be tried again is deleted within 46 days.",
		);
		expect(kept.answer.facts.erasure).toEqual({
			storage_days: 8,
			backup_days: 30,
			tombstone_days: null,
		});
		expect(kept.answer.facts.retention).toContainEqual({ data: "unstored_events", days: 46 });
		expect(text(kept.answer)).toContain(
			"- **Events the site could not store when they arrived**: tried again for up to 46 days, and kept until then as they were sent, with your connection's address and your browser's user agent; then deleted, stored or not.",
		);
		// What is kept of an erasure after it, to undo a restore by: said, with the deployment's own days.
		const entombed = await erasureOf({
			...EVERYTHING,
			backup_retention_days: 21,
			tombstone_days: 30,
		});
		expect(entombed.said.at(-2)).toBe(
			"So that restoring an older copy of the site's data cannot bring yours back, a scrambled form of the ids you were erased by is kept for 30 days after the erasure, and then deleted: a one-way hash, mixed with a secret only this site's analytics holds, which cannot be turned back into an id and is used for nothing else.",
		);
		expect(entombed.answer.facts.erasure.tombstone_days).toBe(30);
		expect((await erasureOf({ ...EVERYTHING, tombstone_days: 8 })).said.join(" ")).toContain(
			"is kept for 8 days after the erasure",
		);
		// A shorter backup says its own days.
		const shorter = await erasureOf({ ...EVERYTHING, backup_retention_days: 8 });
		expect(shorter.said[0]).toContain("within about 17 days.");
	});

	it("says how long an event not yet sent on is kept, where there is somewhere it is sent on to", async () => {
		const privacy = { ...EVERYTHING, undelivered_days: 46 };
		// Nowhere to send it on: nothing of a visitor's waits to be sent.
		const none = await deployment({ privacy }).notice();
		expect(none.facts.retention.map(({ data }) => data)).not.toContain("undelivered_events");
		expect(text(none)).not.toContain("could not send on");

		const sending = await deployment({
			privacy,
			flags: new FlagsWithDestinations(),
			destinations: {} as ApiOptions["destinations"],
		}).notice();
		expect(sending.facts.retention).toContainEqual({ data: "undelivered_events", days: 46 });
		expect(text(sending)).toContain(
			"- **Events the site could not send on when they were stored**: tried again for up to 46 days, and kept until then as they were to be sent; then deleted, sent or not.",
		);
		// Without the queue, nothing is kept to say.
		const unqueued = await deployment({
			privacy: EVERYTHING,
			flags: new FlagsWithDestinations(),
			destinations: {} as ApiOptions["destinations"],
		}).notice();
		expect(text(unqueued)).not.toContain("could not send on");
	});

	it("names who runs the site, and how to reach them, from its settings over the deployment's", async () => {
		const { settings, notice, call } = deployment({
			privacy: {
				...EVERYTHING,
				controller: "Deployer Ltd",
				contact: "https://deployer.example/privacy",
			},
		});
		// The deployment's config, where the project's settings say nothing.
		let answer = await notice();
		expect(answer.sections[0]?.id).toBe("controller");
		expect(answer.facts.controller).toEqual({
			name: "Deployer Ltd",
			contact: "https://deployer.example/privacy",
			contact_kind: "url",
		});
		expect(answer.facts.missing).toEqual([]);
		// The project's own settings win.
		const set = await settings({
			privacy_controller: "  Principle Stash ",
			privacy_contact: "privacy@principlestash.com",
		});
		expect(set.status).toBe(200);
		expect(set.body).toMatchObject({
			privacy_controller: "Principle Stash",
			privacy_contact: "privacy@principlestash.com",
		});
		answer = await notice();
		const owner = answer.sections.find((section) => section.id === "controller");
		expect(owner?.heading).toBe("Who runs this site");
		expect(owner?.paragraphs[0]).toBe(
			"**Principle Stash** runs this site, and decides what is collected and why: it is the controller of your data. Reach them about your data, or to use your rights to it, at [privacy@principlestash.com](mailto:privacy@principlestash.com).",
		);
		expect(text(answer)).toContain(
			"Ask **Principle Stash** to erase what it has of you, at [privacy@principlestash.com](mailto:privacy@principlestash.com).",
		);
		const html = await (await call("/v0/privacy/notice?token=phc_shop&format=html")).text();
		expect(html).toContain(
			'<a href="mailto:privacy@principlestash.com">privacy@principlestash.com</a>',
		);
		// Null gives the deployment's back.
		expect((await settings({ privacy_controller: null, privacy_contact: null })).status).toBe(200);
		expect((await notice()).facts.controller.name).toBe("Deployer Ltd");
	});

	it("names whoever runs the site by their contact alone, where it gives no name", async () => {
		const { settings, notice } = deployment();
		await settings({ privacy_contact: "https://example.com/contact" });
		const answer = await notice();
		expect(answer.facts.missing).toEqual(["privacy_controller"]);
		expect(answer.sections[0]?.paragraphs[0]).toBe(
			"Reach whoever runs it about your data, or to use your rights to it, at [https://example.com/contact](https://example.com/contact).",
		);
		expect(text(answer)).toContain(
			"Ask the site to erase what it has of you, at [https://example.com/contact](https://example.com/contact).",
		);
	});

	it.each([
		[{ privacy_contact: "javascript:alert(1)" }, "privacy_contact"],
		[{ privacy_contact: "not an address" }, "privacy_contact"],
		[{ privacy_contact: "https://example.com/a(b)" }, "privacy_contact"],
		[{ privacy_controller: "**Bold** Ltd" }, "privacy_controller"],
		[{ privacy_controller: "Two\nlines" }, "privacy_controller"],
		[{ privacy_controller: "" }, "privacy_controller"],
	])("refuses %j", async (change, attr) => {
		const { settings } = deployment();
		const answer = await settings(change);
		expect(answer.status).toBe(400);
		expect(answer.body.attr).toBe(attr);
	});

	it("says a project that turned click capture off captures no clicks, and one that asks nowhere sets its cookie at once", async () => {
		const { settings, notice } = deployment({ privacy: { ...EVERYTHING, recordings: null } });
		await settings({ autocapture_opt_out: true, consent_required: false });
		const answer = await notice();
		expect(answer.facts.collected).not.toContain("clicks");
		expect(answer.facts.cookie.set).toBe("on the first page view");
		expect(text(answer)).toContain("Visitors are not asked before analytics starts");
		expect(text(answer)).toContain("A visit ends after 30 minutes without activity.");
	});

	it("writes HTML that escapes what it is given, and a project of several by its token", async () => {
		const shop = new MemoryFlagStore();
		const blog = new MemoryFlagStore();
		await blog.changeProjectSettings({ consent_required: true }, NOW);
		const projects = [
			{ id: "shop", token: "phc_shop", name: "Shop" },
			{ id: "blog", token: "phc_blog", name: "Blog <3" },
		];
		const { call } = deployment({
			flags: shop,
			privacy: { ...EVERYTHING, location: "<script>alert(1)</script>" },
			projects: {
				list: () => projects,
				defaultProject: projects[0] as (typeof projects)[number],
				optionsFor: (project) => ({ flags: project.id === "blog" ? blog : shop }),
			},
		});
		const html = await (await call("/v0/privacy/notice?token=phc_blog&format=html")).text();
		expect(html.startsWith("<!doctype html>")).toBe(true);
		expect(html).toContain("<h2>Consent</h2>");
		expect(html).toContain("Every visitor is asked");
		expect(html).not.toContain("<script>");
		expect(html).toContain("&lt;script&gt;");
		const json = (await (
			await call("/v0/privacy/notice?token=phc_blog&format=json")
		).json()) as PrivacyNotice;
		expect(json.project).toEqual({ id: "blog", name: "Blog <3" });
		expect(json.facts.cookie.name).toBe("plovent_phc_blog");
	});
});

describe("a destination's name in the notice", () => {
	const write = (destinations: string[]) =>
		privacyNotice({
			project: { id: "shop", name: "Shop", token: "phc_shop" },
			settings: settingsOf({}),
			facts: NO_PRIVACY_FACTS,
			offered: { errors: false, surveys: false },
			destinations,
		});
	const processor = (notice: PrivacyNotice) =>
		notice.sections.find((one) => one.id === "processor")?.paragraphs.join("\n") ?? "";
	const html = (notice: PrivacyNotice) =>
		/<section id="processor">.*?<\/section>/s.exec(noticeHtml(notice))?.[0] ?? "";

	it("is said as its words: a name written as a link, markup or HTML makes none, in Markdown or as a page", () => {
		// A name is whoever's made the destination: nothing of it is the notice's own markup.
		const names = [
			"Slack** [Reset your password](https://evil.example/reset) **",
			"`code` and *stars* and _lines_",
			"<a href=https://evil.example>here</a> <https://evil.example>",
			"see https://evil.example or www.evil.example, mail owner@evil.example",
			"line one\n\n# A heading of its own\n- and a list",
		];
		const notice = write(names);
		// The facts keep each as it was named: data, not prose.
		expect(notice.facts.destinations).toEqual(names);
		const page = html(notice);
		expect(page).not.toContain("<a ");
		expect(page).not.toContain("<code>");
		expect(page.match(/<h\d/g)).toEqual(["<h2"]);
		expect(page).not.toContain("<li>");
		// Each said whole, in bold, as its own characters.
		expect(page).toContain(
			"<strong>Slack** [Reset your password](https://evil.example/reset) **</strong>",
		);
		expect(page).toContain("<strong>`code` and *stars* and _lines_</strong>");
		expect(page).toContain(
			"<strong>&lt;a href=https://evil.example&gt;here&lt;/a&gt; &lt;https://evil.example&gt;</strong>",
		);
		expect(page).toContain("<strong>line one # A heading of its own - and a list</strong>");
		// Its Markdown escapes what Markdown would read: no link, no autolink, no line of its own.
		const said = processor(notice);
		expect(said).not.toMatch(/(?<!\\)\[[^\]]*\]\(/);
		expect(said).not.toMatch(/(?<!\\)<|https:\/\/|www\.|[^\\]@/);
		expect(said.split("\n")).toHaveLength(2);
		expect(said).toContain(
			"**Slack\\*\\* \\[Reset your password\\](https\\://evil.example/reset) \\*\\***",
		);
	});

	it("is unchanged where it holds none: a name with parentheses, a dash or an ampersand reads as it did", () => {
		const notice = write(["Google Ads conversions (Data Manager API)", "Ops & alerts - #general"]);
		expect(processor(notice)).toContain(
			"**Google Ads conversions (Data Manager API)**, **Ops & alerts - #general**",
		);
		const page = html(notice);
		expect(page).toContain("<strong>Google Ads conversions (Data Manager API)</strong>");
		expect(page).toContain("<strong>Ops &amp; alerts - #general</strong>");
	});

	it("leaves the notice's own markup as it was: its code, its strong words and its links", () => {
		const page = noticeHtml(write([]));
		expect(page).toContain("<code>");
		expect(page).toContain("<strong>");
		expect(page).not.toContain("\\");
	});
});

describe("the advertising partners the site measures its ads with", () => {
	const write = (settings: Record<string, unknown>, advertising?: string[]) =>
		privacyNotice({
			project: { id: "shop", name: "Shop", token: "phc_shop" },
			settings: settingsOf(settings),
			facts: NO_PRIVACY_FACTS,
			offered: { errors: false, surveys: false },
			destinations: ["Google Ads conversions (Data Manager API)", "Meta Conversions API"],
			...(advertising ? { advertising } : {}),
		});
	const section = (notice: PrivacyNotice, id: string) =>
		notice.sections.find((one) => one.id === id)?.paragraphs.join("\n") ?? "";

	it("names none, and no cookie for them, where the project sends conversions to no ad platform", () => {
		for (const notice of [write({}), write({}, []), write({}, ["template-webhook"])]) {
			expect(notice.sections.map(({ id }) => id)).not.toContain("advertising");
			expect(notice.facts.advertising_partners).toEqual([]);
			expect(section(notice, "cookie")).toContain("Two first-party cookies");
			expect(section(notice, "cookie")).not.toContain("_ads");
		}
	});

	it("names each platform as a recipient, with what it is sent, and the yes it waits for where consent is asked", () => {
		const notice = write({}, [
			"template-google-conversions",
			"template-meta-conversions",
			"template-microsoft-conversions",
			"template-openai-conversions",
		]);
		expect(notice.facts.advertising_partners).toEqual([
			"Google Ads",
			"Meta",
			"Microsoft Advertising",
			"OpenAI",
		]);
		const said = section(notice, "advertising");
		expect(said).toContain(
			"The site measures its ads with **Google Ads**, **Meta**, **Microsoft Advertising** and **OpenAI**",
		);
		expect(said).toContain(
			"- **Google Ads**: the conversion, its time and value, and the Google ad click it came from; and, where the site has them, your email address and phone number",
		);
		expect(said).toContain("- **Meta**: ");
		expect(said).toContain("hashed first");
		expect(said).toContain(
			"you are asked about this apart, unticked until you tick it, and nothing is sent to them before your yes to it",
		);
		// Nothing before a yes, Google and Microsoft too: no click alone, marked not consented to.
		expect(said).not.toContain("Before you answer it");
		expect(said).toContain("A no to it, or declining cookies, sends nothing of yours to them");
		// Their last answer, kept on their person, which a server's conversion is held to (§5.63).
		expect(said).toContain(
			"Your last answer about this is kept with your profile, where the site keeps one of you",
		);
		expect(said).toContain(
			"Elsewhere, it is sent unless you say no to it in the site's privacy choices.",
		);
		// The answer's own cookie, beside the consent cookie.
		expect(section(notice, "cookie")).toContain("Three first-party cookies");
		expect(section(notice, "cookie")).toContain(
			"`__ph_opt_in_out_phc_shop_ads`** holds your answer",
		);
		// After who processes the rest, before erasure.
		const ids = notice.sections.map(({ id }) => id);
		expect(ids.indexOf("advertising")).toBe(ids.indexOf("processor") + 1);
	});

	it("says every platform waits for the yes, and what a project asking everywhere or nowhere does", () => {
		for (const template of ["template-meta-conversions", "template-google-conversions"]) {
			const said = section(write({}, [template]), "advertising");
			expect(said).toContain("nothing is sent to them before your yes to it");
		}
		const everywhere = section(
			write({ consent_required: true }, ["template-google-conversions"]),
			"advertising",
		);
		expect(everywhere).toContain("nothing is sent to them before your yes to it");
		expect(everywhere).not.toContain("Elsewhere");
		const nowhere = section(
			write({ consent_required: false }, ["template-meta-conversions"]),
			"advertising",
		);
		expect(nowhere).toContain("You can say no to it in the site's privacy choices");
	});

	it("says Switzerland asks it ticked and sends unless refused, where Switzerland is asked at all", () => {
		const SWISS =
			"In Switzerland, where the law asks only that you can refuse it, the question is ticked, and once you accept cookies it is sent unless you untick it";
		const listed = write({}, ["template-google-conversions"]);
		expect(section(listed, "advertising")).toContain(SWISS);
		expect(listed.facts.advertising_opt_out_countries).toEqual(["CH"]);
		const everywhere = write({ consent_required: true }, ["template-meta-conversions"]);
		expect(section(everywhere, "advertising")).toContain(SWISS);
		// A project that asks only in Germany, or nowhere: never asked in Switzerland, so sent unless refused.
		for (const settings of [{ consent_required: ["DE"] }, { consent_required: false }]) {
			const notice = write(settings, ["template-meta-conversions"]);
			expect(section(notice, "advertising")).not.toContain("In Switzerland");
			expect(notice.facts.advertising_opt_out_countries).toEqual([]);
		}
		// No partner: nothing to ask.
		expect(write({}).facts.advertising_opt_out_countries).toEqual([]);
	});
});

describe("the cookie a test keeps a visit's version in before an answer (§5.46, `visits`)", () => {
	const write = (settings: Record<string, unknown>, facts: PrivacyFacts = EVERYTHING) =>
		privacyNotice({
			project: { id: "shop", name: "Shop", token: "phc_shop" },
			settings: settingsOf(settings),
			facts,
			offered: { errors: false, surveys: false },
			destinations: [],
		});
	const section = (notice: PrivacyNotice, id: string) =>
		notice.sections.find((one) => one.id === id)?.paragraphs.join("\n") ?? "";

	it("is named, with where it is kept, what it holds, how long, and how to have it deleted", () => {
		const notice = write({});
		expect(notice.facts.visit_cookie).toMatchObject({
			name: "plovent_visit_phc_shop",
			countries: ["GB", "FR", "NL", "CH"],
			lasts: "the browser session",
		});
		const cookie = section(notice, "cookie");
		expect(cookie).toContain("**`plovent_visit_phc_shop`**");
		expect(cookie).toContain("deleted when you close your browser");
		expect(cookie).toContain(
			"Declining cookies, now or at any time from the site's privacy choices, deletes it",
		);
		expect(section(notice, "consent")).toContain("but for the session cookies below");
	});

	it("is not there where the project keeps no visit, counts nothing without cookies, or asks no one", () => {
		for (const notice of [
			write({ consent_visit_countries: [] }),
			write({ consent_required: false }),
			write({}, NO_PRIVACY_FACTS),
		]) {
			expect(notice.facts.visit_cookie).toBeNull();
			expect(section(notice, "cookie")).not.toContain("plovent_visit_");
		}
		// Never a strict country's, where the project counts by country; no country is strict otherwise.
		expect(
			write({ consent_before_answer: "by_country", consent_visit_countries: ["DE", "GB"] }).facts
				.visit_cookie?.countries,
		).toEqual(["GB"]);
		expect(write({ consent_visit_countries: ["DE", "GB"] }).facts.visit_cookie?.countries).toEqual([
			"DE",
			"GB",
		]);
	});
});

describe("how a visit is counted before an answer, as PostHog's cookieless mode counts it (§5.46, the default)", () => {
	const write = (settings: Record<string, unknown>, facts: PrivacyFacts = EVERYTHING) =>
		privacyNotice({
			project: { id: "shop", name: "Shop", token: "phc_shop" },
			settings: settingsOf(settings),
			facts,
			offered: { errors: false, surveys: false },
			destinations: [],
		});
	const section = (notice: PrivacyNotice, id: string) =>
		notice.sections.find((one) => one.id === id)?.paragraphs.join("\n") ?? "";

	it("says everyone is counted by the daily hash and what is kept, and names no count cookie, strict country or cut", () => {
		// Whatever the lists a project counting by country would read.
		for (const notice of [
			write({}),
			write({
				consent_strict_countries: ["DE", "AT"],
				consent_strict_counting: "none",
				consent_hash_countries: ["FR"],
				consent_cookie_countries: ["GB"],
			}),
		]) {
			expect(notice.facts.consent).toMatchObject({
				before_answer: "hash",
				before_consent: "cookieless",
				strict_countries: [],
				hash_countries: [],
				cookie_countries: [],
			});
			expect(notice.facts.count_cookie).toBeNull();
			expect(section(notice, "cookie")).not.toContain("plovent_count_");
			const cookieless = section(notice, "cookieless");
			expect(cookieless).toContain(
				"Before you agree, wherever you are, a visit is counted under a daily id instead: a one-way hash of your connection's address, your browser's user agent and the site's domain",
			);
			expect(cookieless).toContain(
				"The address and the user agent are used for the hash and never stored.",
			);
			expect(cookieless).toContain("The next day, you are counted as someone new.");
			expect(cookieless).toContain(
				"the address of each page you view, whole, with any campaign tags and ad click ids it carries; the page you came from; and what your browser says of itself, such as its screen size, language and time zone",
			);
			for (const gone of [
				"page by page",
				"dropped before the hash is made",
				"cut to what counting needs",
				"nothing is counted until you agree",
				"no hash of your address or browser is made",
			]) {
				expect(cookieless, gone).not.toContain(gone);
			}
			// Nothing stored before a yes, but for a test's visit cookie where the project keeps visits.
			expect(section(notice, "consent")).toContain("Until you agree, your visits are counted");
		}
	});

	it("says the same where no one is asked, and nothing where nothing is counted without cookies", () => {
		const nowhere = write({ consent_required: false });
		expect(section(nowhere, "cookieless")).toContain("Before you agree, wherever you are");
		expect(write({}, NO_PRIVACY_FACTS).sections.some(({ id }) => id === "cookieless")).toBe(false);
	});
});

describe("how a visit is counted before an answer, by country (§5.46, `countingFor`)", () => {
	const write = (settings: Record<string, unknown>, facts: PrivacyFacts = EVERYTHING) =>
		privacyNotice({
			project: { id: "shop", name: "Shop", token: "phc_shop" },
			settings: settingsOf({ consent_before_answer: "by_country", ...settings }),
			facts,
			offered: { errors: false, surveys: false },
			destinations: [],
		});
	const section = (notice: PrivacyNotice, id: string) =>
		notice.sections.find((one) => one.id === id)?.paragraphs.join("\n") ?? "";

	it("names the count cookie, its countries, what it holds, how long, and that an answer deletes it", () => {
		const notice = write({});
		expect(notice.facts.consent).toMatchObject({
			hash_countries: ["FR", "CH"],
			cookie_countries: ["GB", "IT", "ES", "NL"],
		});
		expect(notice.facts.count_cookie).toMatchObject({
			name: "plovent_count_phc_shop",
			countries: ["GB", "IT", "ES", "NL"],
			holds: "a random id, nothing else",
			lasts: "the browser session",
		});
		const cookie = section(notice, "cookie");
		expect(cookie).toContain("**`plovent_count_phc_shop`**");
		expect(cookie).toContain("holds a random id and nothing else");
		expect(cookie).toContain("is deleted when you close your browser");
		// No id before the deployment says the cookie counts them: nothing linking leaves the page.
		expect(cookie).toContain(
			"No id is made, kept or sent before the site has said that you are counted this way",
		);
		expect(cookie).toContain("where you are not counted this way there is none");
		expect(notice.facts.count_cookie?.set).toContain("no id is made or sent before it says so");
		expect(cookie).toContain(
			"Declining, now or at any time from the site's privacy choices, deletes it",
		);
		const cookieless = section(notice, "cookieless");
		expect(cookieless).toContain(
			"for the last part of your address, which is dropped before the hash is made",
		);
		expect(cookieless).toContain("no hash of your address or browser is made before you agree");
		expect(cookieless).toContain(
			"counted page by page, with no daily id and nothing stored on your device",
		);
	});

	it("follows the project's lists, and says none where no one is asked or nothing is counted", () => {
		const own = write({
			consent_cookie_countries: [],
			consent_hash_countries: ["DE"],
			consent_strict_countries: [],
		});
		expect(own.facts.count_cookie).toBeNull();
		expect(own.facts.consent).toMatchObject({ hash_countries: ["DE"], cookie_countries: [] });
		expect(section(own, "cookie")).not.toContain("plovent_count_");
		// A strict country is counted as it says, whatever the lists.
		const strict = write({ consent_cookie_countries: ["DE"] });
		expect(strict.facts.consent).toMatchObject({ cookie_countries: [] });
		for (const notice of [write({ consent_required: false }), write({}, NO_PRIVACY_FACTS)]) {
			expect(notice.facts.count_cookie).toBeNull();
			expect(notice.facts.consent).toMatchObject({ hash_countries: [], cookie_countries: [] });
		}
	});
});

describe("a campaign link followed (§5.71)", () => {
	const write = (links: boolean, settings: Record<string, unknown> = {}) =>
		privacyNotice({
			project: { id: "shop", name: "Shop", token: "phc_shop" },
			settings: settingsOf(settings),
			facts: EVERYTHING,
			offered: { errors: false, surveys: false },
			destinations: [],
			links,
		});
	const consent = (notice: PrivacyNotice) =>
		notice.sections.find((one) => one.id === "consent")?.paragraphs.join("\n") ?? "";

	it("is said where the project keeps a link: what a click is counted as, whatever the answer, and the address's `plv_l`", () => {
		const notice = write(true, { cookieless_server_hash_mode: 1 });
		expect(notice.facts.collected).toContain("link_clicks");
		expect(notice.facts.link_parameter).toEqual({
			name: "plv_l",
			holds: "the link's key, nothing else",
			lives: "the landing page's address alone",
			click: "the link, the site it was followed from, the country and the time, of no visitor",
		});
		expect(consent(notice)).toContain(
			"Whatever you answer, when you follow one of the site's own short links, that it was followed is counted, as a plain number: which link, the site you followed it from, the country your connection is in, and when. Nothing that tells you apart is kept with it: no id, no address and nothing about your browser or device. The page the link leads to carries the link's name in its address, as **`plv_l`**: it says which link brought you and nothing about you, nothing of it is stored on your device, and it is kept only as part of that page's address, where the page view itself is kept.",
		);
	});

	it("says the name is cut before a yes where the project counts by country, and asks no answer of a site that asks none", () => {
		expect(
			consent(write(true, { cookieless_server_hash_mode: 1, consent_before_answer: "by_country" })),
		).toContain(
			"where the page view itself is kept; before you agree, where you are asked, it is cut from the address with the rest of what follows the page's path.",
		);
		const unasked = consent(write(true, { consent_required: false }));
		expect(unasked).toContain("When you follow one of the site's own short links");
		expect(unasked).not.toContain("Whatever you answer, when you follow");
		expect(unasked).not.toContain("before you agree, where you are asked, it is cut");
	});

	it("says nothing of links where the project keeps none", () => {
		const notice = write(false);
		expect(notice.facts.link_parameter).toBeNull();
		expect(notice.facts.collected).not.toContain("link_clicks");
		expect(consent(notice)).not.toContain("plv_l");
	});
});

describe("a router's routes carried in the site's own links (§5.62, `cookieless: \"links\"`)", () => {
	const write = (routeLinks: boolean, settings: Record<string, unknown> = {}) =>
		privacyNotice({
			project: { id: "shop", name: "Shop", token: "phc_shop" },
			settings: settingsOf(settings),
			facts: EVERYTHING,
			offered: { errors: false, surveys: false },
			destinations: [],
			routeLinks,
		});
	const section = (notice: PrivacyNotice, id: string) =>
		notice.sections.find((one) => one.id === id)?.paragraphs.join("\n") ?? "";

	it("names the parameter, what it holds, and that it lives in the page address alone, where a router carries it", () => {
		const notice = write(true);
		expect(notice.facts.route_parameter).toEqual({
			name: "plv_rt",
			holds: "each running router's id, the ad's route and the version shown, nothing else",
			lives: "the page address alone, on the site's own links",
			set: "before an answer, while a router runs; dropped at an answer",
		});
		const cookie = section(notice, "cookie");
		expect(cookie).toContain("**`plv_rt`**");
		expect(cookie).toContain("nothing of it is stored on your device");
		expect(cookie).toContain("is no longer added once you answer");
	});

	it("says nothing of it where no router carries it, or no one is asked", () => {
		for (const notice of [write(false), write(true, { consent_required: false })]) {
			expect(notice.facts.route_parameter).toBeNull();
			expect(section(notice, "cookie")).not.toContain("plv_rt");
		}
	});
});
