import { expect, it } from "vitest";

import { standingOf } from "./connect.tsx";

it("says what needs a person before what is read, and what is read before what isn't", () => {
	expect(standingOf([]).label).toBe("Not connected");
	expect(standingOf(["active"]).label).toBe("Connected");
	expect(standingOf(["active", "paused"]).label).toBe("1 connected");
	expect(standingOf(["paused"]).label).toBe("Paused");
	expect(standingOf(["active", "needs_setup"])).toEqual({ label: "Needs setup", tone: "warning" });
});
