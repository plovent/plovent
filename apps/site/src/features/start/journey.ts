/**
 * Where "Sign in with Cloudflare" leads: one button for someone new and for
 * someone coming back, the next screen decided by what their account holds.
 * Pure, so every branch is tested without Cloudflare.
 */

/** A plovent deployment found in an account: its Worker's name and where it answers. */
export interface Deployment {
	name: string;
	url: string;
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
			return "plovent installed";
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
 * Where a deployment keeps its data: the jurisdictions `pnpm configure` takes
 * (apps/edge-self/src/jurisdiction.ts), FedRAMP's left to the CLI.
 */
export const LOCATIONS = [
	{ id: "auto", label: "Anywhere", note: "The nearest region" },
	{ id: "eu", label: "EU", note: "Kept in the EU" },
	{ id: "us", label: "US", note: "Kept in the US" },
] as const;
export type Location = (typeof LOCATIONS)[number]["id"];
