/**
 * Where "Sign in with Cloudflare" leads: one button for someone new and for
 * someone coming back, the next screen decided by what their account holds.
 * Pure, so every branch is tested without Cloudflare.
 */

/** A Plovent deployment found in an account: its Worker's name and where it answers. */
export interface Deployment {
	name: string;
	url: string;
	/** The release it runs, as its Worker's tags say: none where they don't, as before they did. */
	release?: string;
}

/** What the flow needs to know of one Cloudflare account. */
export interface Account {
	id: string;
	name: string;
	/** Workers Paid, which Pipelines and Containers need; unknown where Cloudflare would not say. */
	plan: "paid" | "free" | "unknown";
	/** Whether the person signed in may create Workers, buckets and the rest in it. */
	canDeploy: boolean;
	deployments: Deployment[];
	/** The release the site installs, which a deployment running another may update to. */
	release?: string;
}

/** The signed-in person, as Cloudflare names them. */
export interface Person {
	id: string;
	email: string;
}

/** The screen an account leads to. */
export type Branch =
	| { kind: "open"; deployment: Deployment }
	| { kind: "choose"; deployments: Deployment[] }
	| { kind: "install" }
	| { kind: "upgrade" }
	| { kind: "ask-admin" };

/**
 * An account's next screen. A deployment already there is opened, whatever
 * the plan or role, as anyone in the account may use it. With none, someone
 * who cannot deploy is sent to an admin, who could upgrade too; a free plan
 * is sent to upgrade; and a plan Cloudflare would not tell is let through to
 * the installer, which finds out first.
 */
export function branchOf(account: Account): Branch {
	const [first, ...rest] = account.deployments;
	if (first && rest.length === 0) return { kind: "open", deployment: first };
	if (first) return { kind: "choose", deployments: account.deployments };
	if (!account.canDeploy) return { kind: "ask-admin" };
	if (account.plan === "free") return { kind: "upgrade" };
	return { kind: "install" };
}

/** What an account's row says of it on the account list. */
export function statusOf(account: Account): string {
	const branch = branchOf(account);
	switch (branch.kind) {
		case "open":
			return "Plovent installed";
		case "choose":
			return `${branch.deployments.length} deployments`;
		case "install":
			return "Ready to install";
		case "upgrade":
			return "Needs Workers Paid";
		case "ask-admin":
			return "An admin installs";
	}
}

/** A deployment's name: what its Workers, bucket and database are called after. */
export const NAME = /^[a-z][a-z0-9-]{1,28}[a-z0-9]$/;

/** Why a name can't be a deployment's, or null where it can. */
export function nameProblem(name: string, account: Account): string | null {
	if (!NAME.test(name))
		return "3 to 30 characters: lowercase letters, digits and dashes, starting with a letter";
	if (account.deployments.some((deployment) => deployment.name === name))
		return "This account already has a deployment of that name";
	return null;
}

/**
 * A hosted Plovent's waitlist entry as a screen sends it, checked, since
 * anyone may send one: an email address, and why they asked, a word of the
 * screens' own (`free_plan`, `no_rights`), left out where it is anything
 * else. Null where the address isn't one.
 */
export function waitlistEntry(sent: unknown): { email: string; reason: string } | null {
	const { email, reason } = (sent ?? {}) as { email?: unknown; reason?: unknown };
	const address = typeof email === "string" ? email.trim().toLowerCase() : "";
	if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(address) || address.length > 254) return null;
	return {
		email: address,
		reason: typeof reason === "string" && /^[a-z_]{1,40}$/u.test(reason) ? reason : "",
	};
}

/**
 * Where a deployment keeps its data. Each is an R2 location hint for its
 * buckets, the events table's home, since Basin Catalog refuses a
 * jurisdiction's bucket (DESIGN.md, residency), and where Cloudflare has one,
 * the jurisdiction its Durable Objects and D1 are kept in
 * (apps/edge-self/src/jurisdiction.ts); FedRAMP's left to the CLI. Asia-Pacific
 * and Oceania have hints only, so they are "near", never "in". The US has two
 * hints; the east is the one taken.
 */
export const LOCATIONS = [
	{
		id: "auto",
		label: "Anywhere",
		note: "Near where it's installed from",
		hint: null,
		jurisdiction: null,
	},
	{ id: "eu", label: "EU", note: "Stored in the EU", hint: "weur", jurisdiction: "eu" },
	{ id: "us", label: "US", note: "Stored in the US", hint: "enam", jurisdiction: "us" },
	{ id: "apac", label: "Asia-Pacific", note: "Placed near it", hint: "apac", jurisdiction: null },
	{ id: "oc", label: "Oceania", note: "Placed near it", hint: "oc", jurisdiction: null },
] as const;
export type Location = (typeof LOCATIONS)[number]["id"];

/**
 * Asia's countries west of the Pacific's reach, which Cloudflare's `apac`
 * hint does not serve: the Middle East and Central Asia, left to Anywhere.
 */
const WEST_ASIA = new Set([
	"AE",
	"AF",
	"AM",
	"AZ",
	"BH",
	"CY",
	"GE",
	"IL",
	"IQ",
	"IR",
	"JO",
	"KG",
	"KW",
	"KZ",
	"LB",
	"OM",
	"PS",
	"QA",
	"SA",
	"SY",
	"TJ",
	"TM",
	"TR",
	"UZ",
	"YE",
]);

/**
 * The location the install form starts on, from where the person installing
 * is, as Cloudflare's edge saw the request: the EU from an EU country, the
 * US from the US, Asia-Pacific or Oceania from theirs, and Anywhere from the
 * rest, which lands near them anyway. Only where it starts: any is theirs to pick.
 */
export function locationNear(where: {
	country?: string | undefined;
	continent?: string | undefined;
	isEUCountry?: string | undefined;
}): Location {
	if (where.isEUCountry === "1") return "eu";
	if (where.country === "US") return "us";
	if (where.continent === "OC") return "oc";
	if (where.continent === "AS" && !WEST_ASIA.has(where.country ?? "")) return "apac";
	return "auto";
}
