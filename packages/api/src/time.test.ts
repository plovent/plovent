import { describe, expect, it } from "vitest";
import { ApiError } from "./errors.ts";
import { UTC, Zone } from "@plovent/query";
import { type Clock, instantOf, iso, readTime, windowOf } from "./time.ts";

const periodsOf = (
	window: { from: Date; to: Date },
	unit: "day" | "week" | "month",
	weekStart: "sunday" | "monday",
) => UTC.periods({ from: window.from.getTime(), to: window.to.getTime() }, unit, weekStart);

/** A Thursday afternoon. */
const NOW = Date.parse("2026-09-24T15:30:45.123Z");
const sunday: Clock = { now: NOW, weekStart: "sunday" };
const monday: Clock = { now: NOW, weekStart: "monday" };

const at = (value: string | number, role: "from" | "to" = "from", clock = sunday) =>
	iso(instantOf(value, role, clock, "window.from"));

function refusal(run: () => unknown): [number, string, string | undefined] | null {
	try {
		run();
	} catch (error) {
		if (error instanceof ApiError) return [error.status, error.body.code, error.body.attr];
		throw error;
	}
	return null;
}

describe("an instant", () => {
	it("is epoch milliseconds, as a number or as digits", () => {
		expect(at(1790000000000)).toBe("2026-09-21T14:13:20Z");
		expect(at("1790000000000")).toBe("2026-09-21T14:13:20Z");
	});

	it("is a date: the midnight it starts on as `from`, the one it ends on as `to`", () => {
		expect(at("2026-09-21")).toBe("2026-09-21T00:00:00Z");
		expect(at("2026-09-21", "to")).toBe("2026-09-22T00:00:00Z");
	});

	it("is a date-time with an offset", () => {
		expect(at("2026-09-21T09:30:00+02:00")).toBe("2026-09-21T07:30:00Z");
		expect(at("2026-09-21T09:30:00.250Z")).toBe("2026-09-21T09:30:00.250Z");
	});

	it("is refused as a date-time without an offset, which is two instants on two machines", () => {
		expect(refusal(() => at("2026-09-21T09:30:00"))).toEqual([400, "invalid_value", "window.from"]);
	});

	it("is refused as a date that does not exist, rather than slid into the next month", () => {
		expect(refusal(() => at("2026-02-30"))).toEqual([400, "invalid_value", "window.from"]);
	});

	it("is refused as `now` for an end, saying to leave the end out: an agent's first guess", () => {
		try {
			instantOf("now", "to", sunday, "window.to");
			expect.unreachable();
		} catch (error) {
			expect(error).toBeInstanceOf(ApiError);
			expect((error as ApiError).body.detail).toBe(
				"`window.to` has no `now`: leave `to` out to end the window now",
			);
		}
	});
});

describe("a relative date, as PostHog reads one", () => {
	it("cuts to the day, and to the hour for hours", () => {
		expect(at("-7d")).toBe("2026-09-17T00:00:00Z");
		expect(at("-24h")).toBe("2026-09-23T15:00:00Z");
		expect(at("-2w")).toBe("2026-09-10T00:00:00Z");
	});

	it("starts and ends days, weeks, months, quarters and years", () => {
		expect(at("dStart")).toBe("2026-09-24T00:00:00Z");
		expect(at("-1dStart")).toBe("2026-09-23T00:00:00Z");
		expect(at("-1dEnd", "to")).toBe("2026-09-24T00:00:00Z");
		expect(at("mStart")).toBe("2026-09-01T00:00:00Z");
		expect(at("-1mStart")).toBe("2026-08-01T00:00:00Z");
		expect(at("-1mEnd", "to")).toBe("2026-09-01T00:00:00Z");
		expect(at("qStart")).toBe("2026-07-01T00:00:00Z");
		expect(at("yStart")).toBe("2026-01-01T00:00:00Z");
	});

	it("starts weeks on the project's first day", () => {
		expect(at("wStart", "from", sunday)).toBe("2026-09-20T00:00:00Z");
		expect(at("wStart", "from", monday)).toBe("2026-09-21T00:00:00Z");
		expect(at("-1wStart", "from", sunday)).toBe("2026-09-13T00:00:00Z");
		expect(at("-1wEnd", "to", monday)).toBe("2026-09-21T00:00:00Z");
	});

	it("counts calendar months, as relativedelta does", () => {
		const march31 = { now: Date.parse("2026-03-31T10:00:00Z"), weekStart: "sunday" } as const;
		expect(at("-1m", "from", march31)).toBe("2026-02-28T00:00:00Z");
		const leap = { now: Date.parse("2028-02-29T10:00:00Z"), weekStart: "sunday" } as const;
		expect(at("-1y", "from", leap)).toBe("2027-02-28T00:00:00Z");
	});

	it("is refused when it matches nothing, where PostHog would read it as now", () => {
		for (const value of ["7d", "+7d", "-7D", "-7days", "d", "", "yesterday"]) {
			expect(refusal(() => at(value))).toEqual([400, "invalid_value", "window.from"]);
		}
	});

	it("leaves `all` to the question, which looks up the first event: anywhere else it is refused", () => {
		expect(refusal(() => at("all"))).toEqual([400, "invalid_value", "window.from"]);
	});
});

describe("a window", () => {
	it("defaults `to` to now", () => {
		const window = windowOf({ from: "-1d" }, "-7d", sunday);
		expect(iso(window.from.getTime())).toBe("2026-09-23T00:00:00Z");
		expect(window.to.getTime()).toBe(NOW);
		expect(iso(windowOf(undefined, "-7d", sunday).from.getTime())).toBe("2026-09-17T00:00:00Z");
	});

	it("is refused when it ends before it starts", () => {
		expect(
			refusal(() => windowOf({ from: "2026-09-22", to: "2026-09-21T00:00:00Z" }, "-7d", sunday)),
		).toEqual([400, "invalid_value", "window"]);
	});

	it("is refused inside one five-minute roll, the finest a question is asked at", () => {
		const inside = { from: "2026-09-21T10:01:00Z", to: "2026-09-21T10:04:00Z" };
		expect(refusal(() => windowOf(inside, "-7d", sunday))).toEqual([
			400,
			"invalid_value",
			"window",
		]);
	});
});

describe("periods", () => {
	const window = (from: string, to: string) => ({ from: new Date(from), to: new Date(to) });

	it("are every day a window touches", () => {
		expect(
			periodsOf(window("2026-09-21T00:00:00Z", "2026-09-24T00:00:00Z"), "day", "sunday").map((at) =>
				iso(at),
			),
		).toEqual(["2026-09-21T00:00:00Z", "2026-09-22T00:00:00Z", "2026-09-23T00:00:00Z"]);
	});

	it("start before the window when it cuts through one", () => {
		const weeks = periodsOf(
			window("2026-09-24T00:00:00Z", "2026-10-02T00:00:00Z"),
			"week",
			"sunday",
		);
		expect(weeks.map((at) => iso(at))).toEqual(["2026-09-20T00:00:00Z", "2026-09-27T00:00:00Z"]);
		const months = periodsOf(
			window("2026-01-31T00:00:00Z", "2026-03-02T00:00:00Z"),
			"month",
			"sunday",
		);
		expect(months.map((at) => iso(at))).toEqual([
			"2026-01-01T00:00:00Z",
			"2026-02-01T00:00:00Z",
			"2026-03-01T00:00:00Z",
		]);
	});
});

describe("reading a time an engine wrote", () => {
	it("takes R2 SQL's microseconds and DuckDB's space", () => {
		expect(readTime("2026-09-21T00:00:00.000000Z")).toBe(Date.parse("2026-09-21T00:00:00Z"));
		expect(readTime("2026-09-21 00:00:00")).toBe(Date.parse("2026-09-21T00:00:00Z"));
		expect(readTime("2026-09-21T00:00:00.000000000-04:00")).toBe(
			Date.parse("2026-09-21T04:00:00Z"),
		);
		expect(readTime(1790000000000)).toBe(1790000000000);
		expect(readTime("not a time")).toBeNull();
	});
});

describe("in a time zone", () => {
	const berlin: Clock = { now: NOW, weekStart: "monday", zone: Zone.of("Europe/Berlin") };
	const newYork: Clock = {
		now: Date.parse("2026-11-02T15:00:00Z"),
		weekStart: "sunday",
		zone: Zone.of("America/New_York"),
	};
	const inZone = (value: string, clock: Clock, role: "from" | "to" = "from") =>
		(clock.zone as Zone).iso(instantOf(value, role, clock, "window.from"));

	it("reads a date as that zone's day", () => {
		expect(inZone("2026-09-21", berlin)).toBe("2026-09-21T00:00:00+02:00");
		expect(inZone("2026-09-21", berlin, "to")).toBe("2026-09-22T00:00:00+02:00");
		expect(iso(instantOf("2026-09-21", "from", berlin, "x"))).toBe("2026-09-20T22:00:00Z");
	});

	it("counts relative dates on that zone's calendar, across a clock change", () => {
		// New York left summer time on 1 November: seven calendar days back is
		// a week and an hour.
		expect(inZone("-7d", newYork)).toBe("2026-10-26T00:00:00-04:00");
		expect(inZone("dStart", newYork)).toBe("2026-11-02T00:00:00-05:00");
		expect(inZone("wStart", newYork)).toBe("2026-11-01T00:00:00-04:00");
		expect(inZone("-1wEnd", newYork, "to")).toBe("2026-11-01T00:00:00-04:00");
		expect(inZone("-24h", newYork)).toBe("2026-11-01T10:00:00-05:00");
		expect(inZone("mStart", newYork)).toBe("2026-11-01T00:00:00-04:00");
	});

	it("keeps a date-time's own offset", () => {
		expect(inZone("2026-09-21T09:30:00Z", berlin)).toBe("2026-09-21T11:30:00+02:00");
	});

	it("lists a zone's periods, a day of 25 hours among them", () => {
		const zone = Zone.of("America/New_York");
		const days = zone.periods(
			{ from: Date.parse("2026-10-31T04:00:00Z"), to: Date.parse("2026-11-03T05:00:00Z") },
			"day",
			"sunday",
		);
		expect(days.map((at) => zone.iso(at))).toEqual([
			"2026-10-31T00:00:00-04:00",
			"2026-11-01T00:00:00-04:00",
			"2026-11-02T00:00:00-05:00",
		]);
		const hours = zone.periods(
			{ from: Date.parse("2026-11-01T04:00:00Z"), to: Date.parse("2026-11-01T08:00:00Z") },
			"hour",
			"sunday",
		);
		// 01:00 happens twice, an hour apart.
		expect(hours.map((at) => zone.iso(at))).toEqual([
			"2026-11-01T00:00:00-04:00",
			"2026-11-01T01:00:00-04:00",
			"2026-11-01T01:00:00-05:00",
			"2026-11-01T02:00:00-05:00",
		]);
	});

	it("starts a day with no midnight at its first instant", () => {
		const santiago = Zone.of("America/Santiago");
		const start = santiago.startOf(Date.parse("2026-09-06T12:00:00Z"), "day", "sunday");
		expect(santiago.iso(start)).toBe("2026-09-06T01:00:00-03:00");
	});

	it("writes half-hour offsets", () => {
		const kolkata = Zone.of("Asia/Kolkata");
		expect(kolkata.iso(Date.parse("2026-09-21T00:00:00Z"))).toBe("2026-09-21T05:30:00+05:30");
	});
});
