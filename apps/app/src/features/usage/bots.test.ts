import { describe, expect, it } from "vitest";

import type { BotAudit } from "../../lib/api.ts";
import { botSpend, monthStart, networkLabel, senderLabel } from "./bots.ts";

const counts = { dropped: 0, marked: 0, refused: 0 };

function audit(overrides: Partial<BotAudit> = {}): BotAudit {
	return {
		bot_filter: "drop",
		since: "2026-08-05",
		from: "2026-11-01",
		to: "2026-11-04",
		daily_event_quota: 1000,
		taken: 0,
		totals: { dropped: 400, marked: 20, refused: 7 },
		share: null,
		quota_share: null,
		bots: [],
		networks: [],
		reasons: [],
		days: [
			{
				day: "2026-11-04",
				...counts,
				dropped: 50,
				marked: 2,
				taken: 0,
				quota_share: null,
				reasons: [],
			},
			{
				day: "2026-11-02",
				...counts,
				dropped: 350,
				marked: 18,
				taken: 0,
				quota_share: null,
				reasons: [],
			},
		],
		samples: [],
		...overrides,
	};
}

describe("the Bots card's figures", () => {
	it("asks from the UTC month's first day", () => {
		expect(monthStart(Date.parse("2026-11-04T23:59:00Z"))).toBe("2026-11-01");
	});

	it("says the month's and today's left out and marked, each of the quota over its days", () => {
		expect(botSpend(audit())).toEqual({
			month: { dropped: { events: 400, quota: 0.1 }, marked: { events: 20, quota: 0.005 } },
			today: { dropped: { events: 50, quota: 0.05 }, marked: { events: 2, quota: 0.002 } },
		});
	});

	it("says none today where today had none, and no share without a quota", () => {
		const spend = botSpend(audit({ to: "2026-11-05", daily_event_quota: null }));
		expect(spend.today).toEqual({
			dropped: { events: 0, quota: null },
			marked: { events: 0, quota: null },
		});
		expect(spend.month.dropped.quota).toBeNull();
	});

	it("labels a bot, a reason, a network and the rest", () => {
		expect(senderLabel({ name: "Googlebot", kind: "bot" })).toBe("Googlebot");
		expect(senderLabel({ name: "ua_impossible", kind: "reason" })).toBe("Unnamed (ua impossible)");
		expect(senderLabel({ name: null, kind: "other" })).toBe("Others");
		expect(networkLabel({ asn: 15169, as_organization: "Google LLC", kind: "network" })).toBe(
			"Google LLC (AS15169)",
		);
		expect(networkLabel({ asn: null, as_organization: null, kind: "unknown" })).toBe(
			"Unknown, or a server's",
		);
	});
});
