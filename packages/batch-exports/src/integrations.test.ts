/**
 * Integrations as PostHog makes the two kinds an S3 export takes
 * (`posthog/models/integration/aws.py` at `6e7cc9f`): the key pair checked
 * with STS for `aws-s3`, the endpoint checked for `s3-compatible`, each
 * named, each name once a kind; the key pair sealed, never read back.
 */

import { secretBox } from "@plovent/secrets";
import { describe, expect, it } from "vitest";
import { IntegrationError, integrationJson, makeIntegration, sealedFor } from "./integrations.ts";
import { signV4 } from "./s3.ts";

const KEY = btoa(String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)));
const NOW = Date.UTC(2024, 0, 1);

/** STS: the account of the key pair `good`, signed as AWS signs; anything else refused as AWS refuses it. */
const sts = async (url: string, init: RequestInit) => {
	const headers = init.headers as Record<string, string>;
	const resigned = await signV4({
		method: "POST",
		url: new URL(url),
		headers: { "content-type": headers["content-type"] as string },
		payloadHash: headers["x-amz-content-sha256"] as string,
		region: "us-east-1",
		service: "sts",
		accessKeyId: "AKIDGOOD",
		secretAccessKey: "good",
		now: NOW,
	});
	if (resigned.authorization !== headers.authorization) {
		return new Response(
			"<ErrorResponse><Error><Code>SignatureDoesNotMatch</Code><Message>The request signature we calculated does not match the signature you provided.</Message></Error></ErrorResponse>",
			{ status: 403 },
		);
	}
	return new Response(
		"<GetCallerIdentityResponse><GetCallerIdentityResult><Account>123456789012</Account></GetCallerIdentityResult></GetCallerIdentityResponse>",
	);
};

async function make(body: unknown, taken = false) {
	return makeIntegration(body, {
		box: await secretBox(KEY),
		fetch: sts,
		now: NOW,
		by: "admin",
		taken: () => taken,
	});
}

const refusal = async (body: unknown, taken = false) => {
	const error = await make(body, taken).catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(IntegrationError);
	return (error as IntegrationError).message;
};

describe("integrations", () => {
	it("keeps an aws-s3 key pair STS knows, with its account, sealed", async () => {
		const made = await make({
			kind: "aws-s3",
			config: { name: "prod", aws_access_key_id: "AKIDGOOD", aws_secret_access_key: "good" },
		});
		expect(made.config).toEqual({ name: "prod", aws_account_id: "123456789012" });
		expect(JSON.stringify(made)).not.toContain("AKIDGOOD");
		expect(await (await secretBox(KEY)).open(made.sealed, sealedFor("aws-s3", "prod"))).toEqual({
			aws_access_key_id: "AKIDGOOD",
			aws_secret_access_key: "good",
		});
		expect(integrationJson({ ...made, id: 7 })).toEqual({
			id: 7,
			kind: "aws-s3",
			config: { name: "prod", aws_account_id: "123456789012" },
			created_at: new Date(NOW).toISOString(),
			created_by: "admin",
			errors: "",
			display_name: "prod",
		});
	});

	it("refuses a key pair STS refuses", async () => {
		expect(
			await refusal({
				kind: "aws-s3",
				config: { name: "x", aws_access_key_id: "AKIDBAD", aws_secret_access_key: "bad" },
			}),
		).toBe(
			"AWS credentials are not valid: The request signature we calculated does not match the signature you provided.",
		);
	});

	it("keeps an s3-compatible key pair and its endpoint, refusing a private one", async () => {
		const made = await make({
			kind: "s3-compatible",
			config: {
				name: "r2",
				aws_access_key_id: "k",
				aws_secret_access_key: "s",
				endpoint_url: "https://acct.r2.cloudflarestorage.com",
			},
		});
		expect(made.config).toEqual({
			name: "r2",
			endpoint_url: "https://acct.r2.cloudflarestorage.com",
		});
		expect(
			await refusal({
				kind: "s3-compatible",
				config: {
					name: "r2",
					aws_access_key_id: "k",
					aws_secret_access_key: "s",
					endpoint_url: "http://127.0.0.1:9000",
				},
			}),
		).toMatch(/^Invalid endpoint URL: /);
	});

	it("says what is missing, as PostHog says it", async () => {
		expect(await refusal({ kind: "aws-s3", config: {} })).toBe(
			"A name is required for AWS integration",
		);
		expect(await refusal({ kind: "aws-s3", config: { name: "x" } })).toBe(
			"Access key ID is required for AWS integration",
		);
		expect(
			await refusal({
				kind: "s3-compatible",
				config: { name: "x", aws_access_key_id: "k", aws_secret_access_key: "s" },
			}),
		).toBe("Endpoint URL is required for S3-compatible integration");
	});

	it("refuses a name taken, a role, and other kinds", async () => {
		expect(
			await refusal(
				{
					kind: "aws-s3",
					config: { name: "prod", aws_access_key_id: "AKIDGOOD", aws_secret_access_key: "good" },
				},
				true,
			),
		).toBe("An integration named 'prod' already exists");
		expect(
			await refusal({
				kind: "aws-s3",
				config: { name: "x", aws_role_arn: "arn:aws:iam::123456789012:role/x" },
			}),
		).toMatch(/^Role-based/);
		expect(await refusal({ kind: "slack", config: {} })).toBe(
			"Integrations of kind 'slack' are not kept here: only 'aws-s3' and 's3-compatible' are.",
		);
	});
});
