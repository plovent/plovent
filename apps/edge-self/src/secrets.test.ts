import { describe, expect, it } from "vitest";
import { stateSecretOf } from "./secrets.ts";

describe("what signs a change request's request state", () => {
	it("is MCP_STATE_SECRET where it is set, ADMIN_TOKEN until then, and nothing without either", () => {
		expect(stateSecretOf({ MCP_STATE_SECRET: "state", ADMIN_TOKEN: "admin" })).toEqual({
			stateSecret: "state",
		});
		expect(stateSecretOf({ ADMIN_TOKEN: "admin" })).toEqual({ stateSecret: "admin" });
		expect(stateSecretOf({ MCP_STATE_SECRET: "", ADMIN_TOKEN: "admin" })).toEqual({
			stateSecret: "admin",
		});
		expect(stateSecretOf({})).toEqual({});
	});
});
