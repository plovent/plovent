/**
 * An action over one event as a tally counts it live (`match.ts`), held to
 * the SQL that seeds the same tally and answers questions, and to PostHog's
 * action matcher: HogQL's `action_to_expr` (6e7cc9f), which its queries run,
 * and its CDP filters run compiled to bytecode over the elements chain read
 * as ClickHouse's columns read it. Its tests' cases, each run both ways, and
 * both ways over made-up clicks.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ActionSpec, type ActionStep, DIALECTS, filterSql, literal } from "@plovent/query";
import type { Event } from "@plovent/schema";
import { describe, expect, it } from "vitest";
import { eventRow, matchEvent, runnable } from "./match.ts";

/**
 * SQL run by the DuckDB CLI from a file, not stdin: a synchronous call fed
 * through stdin was once left waiting for its end under a full test run.
 */
function duckJson(sql: string): string {
	const dir = mkdtempSync(join(tmpdir(), "duck-"));
	try {
		const file = join(dir, "q.sql");
		writeFileSync(file, sql);
		return execFileSync("duckdb", ["-json", "-f", file], { encoding: "utf8" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function hasDuckDb(): boolean {
	try {
		execFileSync("duckdb", ["--version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

interface Element {
	tag_name?: string;
	attr_class?: string[];
	text?: string;
	href?: string;
	attr_id?: string;
}

/** PostHog's `elements_to_string`: the clicked element first. */
function chainOf(elements: Element[]): string {
	const escape = (text: string) => text.replaceAll('"', '\\"');
	return elements
		.map((element, i) => {
			let out = element.tag_name ?? "";
			for (const name of [...(element.attr_class ?? [])].sort()) out += `.${name}`;
			const attributes: Record<string, string> = {
				...(element.text ? { text: element.text } : {}),
				"nth-child": String(i + 1),
				"nth-of-type": "1",
				...(element.href ? { href: element.href } : {}),
				...(element.attr_id ? { attr_id: element.attr_id } : {}),
			};
			const sorted = Object.entries(attributes).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
			return `${out}:${sorted.map(([k, v]) => `${k}="${escape(v)}"`).join("")}`;
		})
		.join(";");
}

interface Made {
	event?: string;
	url?: string;
	elements?: Element[];
	/** The chain as it is, in place of `elements`. */
	chain?: string;
	properties?: Record<string, unknown>;
}

const eventOf = (made: Made): Event =>
	({
		event: made.event ?? "$autocapture",
		url: made.url ?? null,
		elements_chain: made.chain ?? (made.elements ? chainOf(made.elements) : null),
		properties: JSON.stringify(made.properties ?? {}),
	}) as Event;

const actionOf = (steps: ActionStep[]): ActionSpec => ({ id: 1, steps });

/** Whether each event is the action: in JavaScript, and in DuckDB by the questions' SQL. */
function bothWays(action: ActionSpec, events: Made[]): { js: boolean[]; sql: boolean[] } {
	const node = { type: "action", action } as const;
	const js = events.map((made) => matchEvent(node, eventRow(eventOf(made))));
	const rows = events
		.map((made, i) => {
			const e = eventOf(made);
			const text = (value: string | null) =>
				value === null ? "CAST(NULL AS VARCHAR)" : literal(value);
			return `SELECT ${i} AS i, ${literal(e.event)} AS event, ${text(e.url)} AS url, ${text(e.elements_chain)} AS elements_chain, ${literal(e.properties)} AS properties`;
		})
		.join(" UNION ALL ");
	const where = filterSql(node, { dialect: DIALECTS.duckdb, events: "" });
	const out = duckJson(`SELECT i, coalesce(${where}, false) AS m FROM (${rows}) ORDER BY i;`);
	const sql = (JSON.parse(out) as Array<{ m: boolean }>).map((row) => row.m);
	return { js, sql };
}

/** The action's verdict on each event, the same both ways. */
function verdicts(action: ActionSpec, events: Made[]): boolean[] {
	expect(runnable({ type: "action", action })).toBe(true);
	const { js, sql } = bothWays(action, events);
	expect(js, "JavaScript and SQL agree").toEqual(sql);
	return js;
}

describe.skipIf(!hasDuckDb())("PostHog's action matcher's cases, live and in SQL", () => {
	// `posthog/hogql/test/test_action_to_expr.py`, each case as the events it matches.
	it("matches as test_action_to_expr.py has it", () => {
		expect(
			verdicts(actionOf([{ event: "$autocapture", selector: "a.nav-link.active" }]), [
				{ elements: [{ tag_name: "a", attr_class: ["active", "nav-link"], text: "text" }] },
				{ elements: [{ tag_name: "a", attr_class: ["nav-link"], text: "text" }] },
			]),
		).toEqual([true, false]);
		expect(
			verdicts(
				actionOf([{ event: "$pageview", url: "https://example.com", url_matching: "contains" }]),
				[
					{ event: "$pageview", url: "https://example.com/pricing" },
					{ event: "$pageview", url: "http://example.com/" },
				],
			),
		).toEqual([true, false]);
		expect(
			verdicts(
				actionOf([
					{ event: "$pageview", url: "https://example2.com", url_matching: "regex" },
					{ event: "custom", url: "https://example3.com", url_matching: "exact" },
				]),
				[
					{ event: "$pageview", url: "x https://example2Xcom" },
					{ event: "custom", url: "https://example3.com" },
					{ event: "custom", url: "https://example3.com/" },
				],
			),
		).toEqual([true, true, false]);
		expect(
			verdicts(actionOf([{ event: "$pageview" }, { event: null }]), [{ event: "anything" }]),
		).toEqual([true]);
		const link = (href: string) => ({ elements: [{ tag_name: "a", href }] });
		expect(
			verdicts(
				actionOf([{ event: "$autocapture", href: "https://example4.com", href_matching: "regex" }]),
				[link("https://example4.com/x"), link("https://example5.com")],
			),
		).toEqual([true, false]);
		const said = (text: string) => ({ elements: [{ tag_name: "button", text }] });
		const text = (matching: ActionStep["text_matching"]) =>
			actionOf([{ event: "$autocapture", text: "blabla", text_matching: matching }]);
		expect(verdicts(text("regex"), [said("xblablax"), said("bla bla")])).toEqual([true, false]);
		expect(verdicts(text("contains"), [said("Say BLABLA"), said("bla")])).toEqual([true, false]);
		expect(verdicts(text("exact"), [said("blabla"), said("Blabla")])).toEqual([true, false]);
		expect(verdicts(actionOf([]), [{ event: "anything" }])).toEqual([true]);
	});

	// `posthog/cdp/test/test_filters.py`'s `test_filters_actions`: the action a destination's
	// filters name, `event = '$pageview' AND properties.$current_url LIKE '%docs%'`.
	it("matches a destination's action as test_filters.py compiles it", () => {
		const action = actionOf([{ event: "$pageview", url: "docs", url_matching: "contains" }]);
		expect(
			verdicts(action, [
				{ event: "$pageview", url: "https://ex.com/docs/a" },
				{ event: "$pageview", url: "https://ex.com/Docs" },
				{ event: "click", url: "https://ex.com/docs" },
			]),
		).toEqual([true, false, false]);
	});

	// `nodejs/src/cdp/utils/hog-function-filtering.test.ts`: the chain read as ClickHouse's
	// columns read it, the first `href`, each text, each id, the elements named.
	it("reads the elements chain as hog-function-filtering.test.ts has it", () => {
		const chain = 'a:href="https://example.com":text="Click me":attr_id="button1";button';
		const click = { event: "$autocapture", chain } as const;
		const step = (fields: ActionStep) => actionOf([{ event: "$autocapture", ...fields }]);
		const asked: ActionStep[] = [
			{ href: "https://example.com" },
			{ text: "Click me" },
			{ selector: "#button1" },
			{ tag_name: "button" },
			{ selector: "button" },
			{ href: "https://example.org" },
			{ text: "Click" },
			{ selector: "#button2" },
		];
		expect(asked.map((fields) => verdicts(step(fields), [click])[0])).toEqual([
			true,
			true,
			true,
			true,
			true,
			false,
			false,
			false,
		]);
	});
});

describe.skipIf(!hasDuckDb())("an action over made-up clicks, live and in SQL", () => {
	it("is the same event by event, whatever its steps ask", () => {
		let seed = 11;
		const random = () => {
			seed = (seed * 48271) % 2147483647;
			return seed / 2147483647;
		};
		const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)] as T;
		const TAGS = ["a", "button", "div", "span", "form", "h1", "main", "input"];
		const CLASSES = ["cta", "primary", "nav-link", "active", "btn"];
		const TEXTS = ["Sign up", "sign up now", "Pricing", "Buy", "Hallo!", "Get started", 'x"y'];
		const HREFS = ["/pricing", "https://ex.com/signup", "/docs/a_b", "/Pricing"];
		const element = (): Element => ({
			tag_name: pick(TAGS),
			...(random() < 0.5 ? { attr_class: [pick(CLASSES), pick(CLASSES)] } : {}),
			...(random() < 0.4 ? { text: pick(TEXTS) } : {}),
			...(random() < 0.3 ? { href: pick(HREFS) } : {}),
			...(random() < 0.15 ? { attr_id: pick(["signup", "nav", "go"]) } : {}),
		});
		const events: Made[] = Array.from({ length: 400 }, () => ({
			event: pick(["$autocapture", "$autocapture", "$pageview", "signup"]),
			url: pick(["https://ex.com/pricing", "https://ex.com/", "https://EX.com/Pricing?a=1", "x"]),
			...(random() < 0.9
				? { elements: Array.from({ length: 1 + Math.floor(random() * 4) }, element) }
				: {}),
			properties: random() < 0.5 ? { plan: pick(["pro", "free", "Pro"]) } : {},
		}));
		const ACTIONS: ActionStep[][] = [
			[{ event: "$autocapture", selector: "button.cta" }],
			[{ event: "$autocapture", selector: "main a" }],
			[{ event: "$autocapture", selector: "#signup" }],
			[{ event: "$autocapture", selector: "form > button.primary" }],
			[{ event: "$autocapture", tag_name: "a" }],
			[{ event: "$autocapture", text: "Sign up" }],
			[{ event: "$autocapture", text: "SIGN", text_matching: "contains" }],
			[{ event: "$autocapture", text: "^(Sign|Get) ", text_matching: "regex" }],
			[{ event: "$autocapture", text: 'x"y' }],
			[{ event: "$autocapture", href: "/pricing" }],
			[{ event: "$autocapture", href: "PRICING", href_matching: "contains" }],
			[{ event: "$autocapture", href: "a_b", href_matching: "contains" }],
			[{ event: "$autocapture", href: "^/docs", href_matching: "regex" }],
			[{ url: "pricing" }, { event: "signup" }],
			[{ event: "$pageview", url: "ex.com/", url_matching: "exact" }],
			[{ url: "(?i)pricing", url_matching: "regex", event: "$pageview" }],
			[
				{
					event: "$autocapture",
					text: "Pricing",
					properties: { type: "event", key: "plan", operator: "exact", value: ["pro"] },
				},
			],
		];
		let matched = 0;
		for (const steps of ACTIONS) {
			const action = actionOf(steps);
			expect(runnable({ type: "action", action }), JSON.stringify(steps)).toBe(true);
			const { js, sql } = bothWays(action, events);
			expect(js, JSON.stringify(steps)).toEqual(sql);
			matched += js.filter(Boolean).length;
		}
		expect(matched).toBeGreaterThan(200);
	});
});

describe("which actions a tally can count", () => {
	it("leaves out an action reading a person property, a date, or a pattern RE2 cannot run", () => {
		const one = (step: ActionStep) => runnable({ type: "action", action: actionOf([step]) });
		expect(
			one({ event: "a", properties: { type: "person", key: "plan", operator: "is_set" } }),
		).toBe(false);
		expect(
			one({
				event: "a",
				properties: { type: "event", key: "at", operator: "is_date_after", value: 0 },
			}),
		).toBe(false);
		expect(one({ event: "a", url: "(?=x)", url_matching: "regex" })).toBe(false);
		expect(one({ event: "$autocapture", text: "(?<=a)b", text_matching: "regex" })).toBe(false);
		expect(one({ event: "$autocapture", text: "(?i)go", text_matching: "regex" })).toBe(true);
	});
});
