/**
 * Integrations: credentials a project keeps once and its batch exports
 * name, as PostHog keeps them (`posthog/api/integration.py` and
 * `posthog/models/integration/aws.py` at `6e7cc9f`, MIT), for the two kinds
 * an S3 export takes:
 * - `aws-s3`: an access key pair, checked with AWS's STS before it is kept
 *   (`GetCallerIdentity`, which needs no permission), its account kept;
 * - `s3-compatible`: a key pair and the service's endpoint, Cloudflare R2's
 *   or another's, refused where it points somewhere private.
 * Each has a name, unique for its kind. The key pair is sealed
 * (`ENCRYPTION_KEY`) and never read back. A role ARN is not taken: assuming
 * one needs PostHog's own AWS role.
 */

import { checkUrl } from "@plovent/destinations";
import type { SecretBox } from "@plovent/secrets";
import { signV4 } from "./s3.ts";

export const INTEGRATION_KINDS = ["aws-s3", "s3-compatible"] as const;
export type IntegrationKind = (typeof INTEGRATION_KINDS)[number];

export interface Integration {
	id: number;
	kind: IntegrationKind;
	/** What reads back: its name, and an AWS account or an endpoint. */
	config: { name: string; aws_account_id?: string; endpoint_url?: string };
	/** The key pair, sealed. */
	sealed: string;
	created_at: number;
	created_by: string | null;
}

export interface KeyPair {
	aws_access_key_id: string;
	aws_secret_access_key: string;
}

export class IntegrationError extends Error {
	override name = "IntegrationError";
	readonly attr: string | undefined;
	constructor(message: string, attr?: string) {
		super(message);
		this.attr = attr;
	}
}

/** What `seal` binds a key pair to: an integration's kind and name, which do not change. */
export const sealedFor = (kind: string, name: string) => `integration:${kind}:${name}`;

function nonEmpty(
	config: Record<string, unknown>,
	key: string,
	friendly: string,
	kind: string,
): string {
	const value = config[key];
	if (typeof value === "string" && value.length > 0) return value;
	throw new IntegrationError(`${friendly} is required for ${kind} integration`, "config");
}

/** AWS's STS, asked who the key pair is: its account, or why it is refused (`validate_aws_credentials`). */
export async function awsAccountOf(
	pair: KeyPair,
	fetch: (url: string, init: RequestInit) => Promise<Response>,
	now: number,
): Promise<string> {
	const url = new URL("https://sts.amazonaws.com/");
	const body = "Action=GetCallerIdentity&Version=2011-06-15";
	const payload = [
		...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))),
	]
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	const signed = await signV4({
		method: "POST",
		url,
		headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
		payloadHash: payload,
		region: "us-east-1",
		service: "sts",
		accessKeyId: pair.aws_access_key_id,
		secretAccessKey: pair.aws_secret_access_key,
		now,
	});
	const { host: _host, ...headers } = signed;
	let response: Response;
	try {
		response = await fetch(url.toString(), { method: "POST", headers, body });
	} catch (error) {
		throw new IntegrationError(
			`Could not validate AWS credentials: ${error instanceof Error ? error.message : String(error)}`,
			"config",
		);
	}
	const text = await response.text();
	if (!response.ok) {
		const message =
			/<Message>([^<]*)<\/Message>/.exec(text)?.[1] ?? `STS answered ${response.status}`;
		throw new IntegrationError(`AWS credentials are not valid: ${message}`, "config");
	}
	const account = /<Account>([^<]*)<\/Account>/.exec(text)?.[1];
	if (!account)
		throw new IntegrationError(
			"Could not validate AWS credentials: STS answered without an account",
			"config",
		);
	return account;
}

export interface CreateDeps {
	box: SecretBox;
	fetch: (url: string, init: RequestInit) => Promise<Response>;
	now: number;
	by: string;
	/** Whether the name is taken for the kind. */
	taken(kind: IntegrationKind, name: string): boolean;
}

/** A request to keep an integration, checked as PostHog checks it: what to store, or why not. */
export async function makeIntegration(
	body: unknown,
	deps: CreateDeps,
): Promise<Omit<Integration, "id">> {
	if (body === null || typeof body !== "object" || Array.isArray(body))
		throw new IntegrationError("Invalid data. Expected a dictionary.");
	const { kind, config } = body as { kind?: unknown; config?: unknown };
	if (kind === undefined || kind === null)
		throw new IntegrationError("This field is required.", "kind");
	if (!INTEGRATION_KINDS.includes(kind as IntegrationKind)) {
		throw new IntegrationError(
			`Integrations of kind '${String(kind)}' are not kept here: only 'aws-s3' and 's3-compatible' are.`,
			"kind",
		);
	}
	const given =
		config !== null && typeof config === "object" && !Array.isArray(config)
			? (config as Record<string, unknown>)
			: {};
	const label = kind === "aws-s3" ? "AWS" : "S3-compatible";
	if (kind === "aws-s3" && "aws_role_arn" in given) {
		throw new IntegrationError(
			"Role-based AWS integrations are not supported here: give an access key pair.",
			"config",
		);
	}
	const name = nonEmpty(given, "name", "A name", label);
	const pair: KeyPair = {
		aws_access_key_id: nonEmpty(given, "aws_access_key_id", "Access key ID", label),
		aws_secret_access_key: nonEmpty(given, "aws_secret_access_key", "Secret access key", label),
	};
	let stored: Integration["config"];
	if (kind === "aws-s3") {
		stored = { name, aws_account_id: await awsAccountOf(pair, deps.fetch, deps.now) };
	} else {
		const endpoint = nonEmpty(given, "endpoint_url", "Endpoint URL", label);
		try {
			checkUrl(endpoint);
		} catch (error) {
			throw new IntegrationError(
				`Invalid endpoint URL: ${error instanceof Error ? error.message : String(error)}`,
				"config",
			);
		}
		stored = { name, endpoint_url: endpoint };
	}
	if (deps.taken(kind as IntegrationKind, name))
		throw new IntegrationError(`An integration named '${name}' already exists`, "config");
	return {
		kind: kind as IntegrationKind,
		config: stored,
		sealed: await deps.box.seal(pair, sealedFor(kind as string, name)),
		created_at: deps.now,
		created_by: deps.by,
	};
}

/** An integration as read: its key pair never. */
export function integrationJson(integration: Integration): Record<string, unknown> {
	return {
		id: integration.id,
		kind: integration.kind,
		config: integration.config,
		created_at: new Date(integration.created_at).toISOString(),
		created_by: integration.created_by,
		errors: "",
		display_name: integration.config.name,
	};
}
