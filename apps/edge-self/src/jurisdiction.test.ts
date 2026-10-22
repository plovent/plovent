/**
 * Where the deployment's Durable Objects are kept: every binding scoped to
 * its `JURISDICTION`, in the Worker's handlers and in each class it exports,
 * and nothing scoped where none is set.
 */

import { describe, expect, it } from "vitest";
import {
	JurisdictionError,
	jurisdictionOf,
	placed,
	placedEnv,
	type JurisdictionVar,
} from "./jurisdiction.ts";

/** A Durable Object binding as a stand-in: what it was scoped to, if anything. */
function namespace(name: string, within: string | null = null) {
	return {
		name,
		within,
		idFromName: (id: string) => `${within ?? "anywhere"}:${name}:${id}`,
		jurisdiction(jurisdiction: string) {
			if (within !== null) throw new Error(`${name} is scoped to ${within} already`);
			return namespace(name, jurisdiction);
		},
	};
}

function deployment(JURISDICTION?: string) {
	return {
		...(JURISDICTION === undefined ? {} : { JURISDICTION }),
		PERSON: namespace("person"),
		FLAGS: namespace("flags"),
		TABLES: { get: () => null },
		STREAM: { send: () => undefined },
		PROJECT_ID: "default",
	};
}

describe("jurisdictionOf", () => {
	it("reads Cloudflare's three, in any case, and none where unset or empty", () => {
		expect(jurisdictionOf("eu")).toBe("eu");
		expect(jurisdictionOf(" US ")).toBe("us");
		expect(jurisdictionOf("fedramp")).toBe("fedramp");
		expect(jurisdictionOf(undefined)).toBeNull();
		expect(jurisdictionOf("")).toBeNull();
	});

	it("refuses anything else, as a location hint", () => {
		expect(() => jurisdictionOf("weur")).toThrow(JurisdictionError);
		expect(() => jurisdictionOf("europe")).toThrow(/one of eu, us, fedramp/);
	});
});

describe("placedEnv", () => {
	it("scopes every Durable Object binding, and leaves the rest as bound", () => {
		const deployed = deployment("eu");
		const env = placedEnv(deployed);
		expect(env.PERSON.within).toBe("eu");
		expect(env.FLAGS.within).toBe("eu");
		expect(env.PERSON.idFromName("p1")).toBe("eu:person:p1");
		expect(env.TABLES).toBe(deployed.TABLES);
		expect(env.STREAM).toBe(deployed.STREAM);
		expect(env.PROJECT_ID).toBe("default");
	});

	it("gives the env itself where none is set", () => {
		const deployed = deployment();
		expect(placedEnv(deployed)).toBe(deployed);
		const empty = deployment("");
		expect(placedEnv(empty)).toBe(empty);
	});

	it("scopes once: the same env for the same env, and for what it gave", () => {
		const deployed = deployment("eu");
		const env = placedEnv(deployed);
		expect(placedEnv(deployed)).toBe(env);
		expect(placedEnv(env)).toBe(env);
	});

	it("fails on a jurisdiction Cloudflare has not", () => {
		expect(() => placedEnv(deployment("weur"))).toThrow(JurisdictionError);
	});
});

describe("placed", () => {
	/** A base constructed `(ctx, env)`, as an object, a Workflow and an entrypoint are. */
	class Base {
		readonly ctx: unknown;
		readonly env: JurisdictionVar & { PERSON: ReturnType<typeof namespace>; PROJECT_ID?: string };
		constructor(ctx: unknown, env: Base["env"]) {
			this.ctx = ctx;
			this.env = env;
		}
	}

	it("constructs the class with its env placed, and ctx as given", () => {
		const ctx = { id: "ctx" };
		const object = new (placed(Base) as unknown as typeof Base)(ctx, deployment("eu"));
		expect(object.ctx).toBe(ctx);
		expect(object.env.PERSON.within).toBe("eu");
	});

	it("composes with a subclass that wires its own env first", () => {
		class Wired extends placed(Base) {
			constructor(ctx: unknown, env: ReturnType<typeof deployment>) {
				super(ctx, { ...env, PROJECT_ID: "wired" });
			}
		}
		const object = new Wired({}, deployment("us")) as unknown as Base;
		expect(object.env.PERSON.within).toBe("us");
		expect(object.env.PROJECT_ID).toBe("wired");
	});

	it("passes the env through where none is set", () => {
		const deployed = deployment();
		const object = new (placed(Base) as unknown as typeof Base)({}, deployed);
		expect(object.env).toBe(deployed);
	});
});
