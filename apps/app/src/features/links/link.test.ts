// @vitest-environment node
// What the Links page works out for itself (API.md §5.71): what is wrong with
// a draft before it is sent, what is sent for a new link and for a change,
// where a draft would land, each link's clicks and credit read from their
// answers, and the option a site pastes.

import { describe, expect, it } from "vitest";

import type { LinkObject } from "../../lib/api.ts";
import {
	clicksByKey,
	clicksQuestion,
	creditByKey,
	creditQuestion,
	draftOf,
	EMPTY,
	editOf,
	hostProblem,
	inputOf,
	landingOf,
	missingBatches,
	pathProblem,
	problemsOf,
	sendable,
	workerOption,
} from "./link.ts";

const LINK: LinkObject = {
	id: "0192f3a0-0000-7000-8000-000000000001",
	key: "spring",
	url: "https://www.example.com/pricing",
	utm_source: "newsletter",
	utm_medium: "email",
	utm_campaign: null,
	utm_term: null,
	utm_content: null,
	note: "April's issue",
	archived: false,
	agent_made: false,
	short_urls: ["https://plovent.example.com/l/spring"],
	created_at: "2026-12-01T09:00:00Z",
	created_by: "oauth:me",
	updated_at: "2026-12-01T09:00:00Z",
	updated_by: "oauth:me",
};

describe("a draft", () => {
	it("is sendable once it has an https: destination, and says what is wrong before", () => {
		expect(sendable(EMPTY, true)).toBe(false);
		expect(problemsOf(EMPTY, true)).toEqual({});
		expect(sendable({ ...EMPTY, url: "https://www.example.com/" }, true)).toBe(true);
		for (const url of [
			"www.example.com",
			"http://www.example.com/",
			"https://ada:secret@www.example.com/",
			"https://www.example.com/?plv_l=other",
		]) {
			expect(problemsOf({ ...EMPTY, url }, true).url, url).toBeTypeOf("string");
			expect(sendable({ ...EMPTY, url }, true), url).toBe(false);
		}
	});

	it("checks a key only for a new link, as the API reads one", () => {
		const draft = { ...EMPTY, url: "https://www.example.com/" };
		for (const key of ["Spring", "-spring", "spring sale", "a".repeat(65)]) {
			expect(problemsOf({ ...draft, key }, true).key, key).toBeTypeOf("string");
			expect(problemsOf({ ...draft, key }, false).key, key).toBeUndefined();
		}
		for (const key of ["spring", "2026_spring-sale", "a".repeat(64)]) {
			expect(problemsOf({ ...draft, key }, true), key).toEqual({});
		}
	});

	it("is sent as a new link with a blank key left out and blank tags as none", () => {
		expect(
			inputOf({ ...EMPTY, url: " https://www.example.com/pricing ", utm_source: " news " }),
		).toEqual({
			url: "https://www.example.com/pricing",
			note: null,
			utm_source: "news",
			utm_medium: null,
			utm_campaign: null,
			utm_term: null,
			utm_content: null,
		});
		expect(inputOf({ ...EMPTY, url: "https://www.example.com/", key: " spring " }).key).toBe(
			"spring",
		);
	});

	it("changes only the fields that differ, a cleared one to none", () => {
		const draft = draftOf(LINK);
		expect(editOf(LINK, draft)).toEqual({});
		expect(
			editOf(LINK, { ...draft, url: "https://www.example.com/plans", utm_medium: "", note: " " }),
		).toEqual({ url: "https://www.example.com/plans", utm_medium: null, note: null });
		// Never its key: a link's is set once.
		expect(editOf(LINK, { ...draft, key: "other" })).toEqual({});
	});

	it("lands where the redirect would send it: tags the destination names are the destination's", () => {
		expect(landingOf(EMPTY)).toBeNull();
		expect(landingOf({ ...EMPTY, url: "http://www.example.com/" })).toBeNull();
		expect(
			landingOf({
				...EMPTY,
				key: "spring",
				url: "https://www.example.com/pricing?utm_source=own&plan=pro",
				utm_source: "newsletter",
				utm_medium: "email",
			}),
		).toBe("https://www.example.com/pricing?utm_source=own&plan=pro&utm_medium=email&plv_l=spring");
		// A key the server will make shows as one to come.
		expect(landingOf({ ...EMPTY, url: "https://www.example.com/" })).toBe(
			"https://www.example.com/?plv_l=…",
		);
		// As does one the API would refuse; and what follows a `#` stays last.
		expect(landingOf({ ...EMPTY, key: "Autumn Sale", url: "https://www.example.com/#top" })).toBe(
			"https://www.example.com/?plv_l=…#top",
		);
	});
});

describe("what the list asks", () => {
	it("is each link's clicks, one number a key", () => {
		expect(clicksQuestion("-30d")).toEqual({
			kind: "trend",
			window: { from: "-30d" },
			interval: "total",
			series: [{ event: "$link_click", math: "total" }],
			breakdowns: [{ type: "event", property: "$link_key" }],
			breakdown_limit: 1000,
		});
		const series = (breakdown: (string | null)[] | null, total: number) => ({
			label: "$link_click",
			breakdown,
			data: [],
			total,
		});
		expect(
			clicksByKey({
				kind: "trend",
				results: { series: [series(["spring"], 12), series(["summer"], 3), series(null, 4)] },
				meta: {},
			} as never),
		).toEqual(
			new Map([
				["spring", 12],
				["summer", 3],
			]),
		);
	});

	it("batches the missing keys within both the filter and request size limits", () => {
		const links = Array.from({ length: 1002 }, (_, i) => ({ key: String(i).padStart(64, "a") }));
		const batches = missingBatches(links, new Map([[String(0).padStart(64, "a"), 0]]));
		expect(batches.map((keys) => keys.length)).toEqual([500, 500, 1]);
		expect(batches.flat()).toEqual(links.slice(1).map((link) => link.key));
		for (const keys of batches) {
			const question = clicksQuestion("-7d", keys);
			expect(JSON.stringify(question).length).toBeLessThan(65536);
			const group = question.filters?.[0];
			if (!group || !("any" in group)) throw new Error("Expected a link key filter");
			expect(group.any).toHaveLength(Math.ceil(keys.length / 100));
			expect(group.any.flatMap((filter) => ("value" in filter ? filter.value : []))).toEqual(keys);
		}
	});
	it("is each link's credit under the model the project's answer is ordered by", () => {
		expect(creditQuestion("purchase", "-7d")).toEqual({
			kind: "attribution",
			window: { from: "-7d" },
			conversion_goal: { event: "purchase" },
			breakdown: "link",
			exclude_unattributed: true,
			limit: 1000,
		});
		const row = (value: string | null, linear: number) => ({
			breakdown_value: value,
			last_touch: { conversions: 99, value: 0, conversion_rate: 0 },
			linear: { conversions: linear, value: 0, conversion_rate: 0 },
		});
		expect(
			creditByKey({
				kind: "attribution",
				results: {
					order_by: { model: "linear", field: "conversions" },
					rows: [row("spring", 2.5), row(null, 7)],
				},
				meta: {},
			} as never),
		).toEqual({ model: "linear", credit: new Map([["spring", 2.5]]) });
		// Another model, read from the same answer.
		expect(
			creditByKey(
				{
					kind: "attribution",
					results: {
						order_by: { model: "linear", field: "conversions" },
						rows: [row("spring", 2.5)],
					},
					meta: {},
				} as never,
				"last_touch",
			),
		).toEqual({ model: "last_touch", credit: new Map([["spring", 99]]) });
		expect(creditByKey({ kind: "attribution", results: null, meta: {} } as never)).toBeNull();
	});
});

describe("the settings", () => {
	it("read a path and a host as the API does, before they are sent", () => {
		for (const path of ["", "/go", "/r/links", " /go "])
			expect(pathProblem(path), path).toBeUndefined();
		for (const path of ["go", "/", "/go?x", "/go//x", "/a b"]) {
			expect(pathProblem(path), path).toBeTypeOf("string");
		}
		for (const host of ["", "apps.apple.com", "*.partner.com", "Apps.Apple.com"]) {
			expect(hostProblem(host), host).toBeUndefined();
		}
		for (const host of [
			"*",
			"localhost",
			"https://apps.apple.com",
			"apps.apple.com/app",
			"a..b",
			"10.0.0.1",
		]) {
			expect(hostProblem(host), host).toBeTypeOf("string");
		}
	});

	it("say the option a site pastes, every former path with it", () => {
		expect(workerOption(null, ["/go"])).toBeNull();
		expect(workerOption("/go", [])).toBe("links: true");
		expect(workerOption("/r", [])).toBe('links: { path: "/r" }');
		expect(workerOption("/r", ["/go", "/l"])).toBe('links: { path: "/r", former: ["/go", "/l"] }');
		// A path it serves now is no former one.
		expect(workerOption("/go", ["/go", "/r"])).toBe('links: { path: "/go", former: ["/r"] }');
	});
});
