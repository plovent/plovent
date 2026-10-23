/**
 * PostHog's tests of a file table's URL, at `6e7cc9f`: every case of
 * `TestValidateWarehouseTableUrlPattern`
 * (`products/warehouse_sources/backend/tests/test_util.py`), under its
 * settings, which here are the deployment's buckets and domain; and the URL
 * cases of `products/data_warehouse/backend/tests/api/test_table.py`
 * (`test_create_columns_blocks_unsafe_url_patterns`,
 * `…_blocks_dns_resolved_internal_ips`, `test_update_table_blocks_unsafe_url_patterns`,
 * `test_create_table_with_internal_bucket_url`,
 * `test_update_table_url_pattern_to_internal_bucket` and the target URLs of
 * `test_update_cannot_repoint_a_table_that_reads_with_the_node_role`).
 * PostHog patches `resolve_host_ips`; here the resolver is the DNS step
 * alone, so an IP literal or a malformed name never reaches it, as in
 * PostHog's unpatched code.
 *
 * Left out: `TestBucketSettingsAreAllTriaged`, which audits Django settings
 * Plovent doesn't have (the deployment lists its buckets); the rest of
 * `test_util.py`, which isn't about URLs (column order kept through jsonb,
 * ClickHouse type names, tables looked up in the database); and the table
 * API's credential and upload rules. The R2 cases are Plovent's.
 */

import { describe, expect, it } from "vitest";
import {
	formatIpAddress,
	isInternalIp,
	OWN_STORAGE_MESSAGE,
	parseIpAddress,
	type Resolve,
	type UrlPatternPolicy,
	validateWarehouseTableUrlPattern,
} from "./url-pattern.ts";

const PUBLIC_IP: Resolve = async () => ["93.184.216.34"];

/** TestValidateWarehouseTableUrlPattern's settings, as the deployment's storage. */
function policy(resolve: Resolve = PUBLIC_IP, extra: string[] = []): UrlPatternPolicy {
	return {
		ownStorageDomains: ["warehouse-files.posthog.example"],
		ownBuckets: [
			"ph-warehouse", // DATAWAREHOUSE_BUCKET and BUCKET_PATH
			"ph-objects",
			"ph-replay",
			"ph-ch-backups",
			"ph-identity-matching",
			"ph-web-analytics",
			"ph-query-log-archive",
			"ph-batch-export-staging",
			...extra,
		],
		resolve,
	};
}

/** A resolver that answers from a table, and records what it was asked. */
function dns(answers: Record<string, string[]> = {}): Resolve & { asked: string[] } {
	const asked: string[] = [];
	const resolve = async (host: string) => {
		asked.push(host);
		return answers[host] ?? [];
	};
	return Object.assign(resolve, { asked });
}

describe("TestValidateWarehouseTableUrlPattern", () => {
	it.each([
		// One bucket answers to several names; each reaches the deployment's own storage.
		["virtual_hosted_global", "https://ph-warehouse.s3.amazonaws.com/file_uploads/team_2/x.csv"],
		[
			"virtual_hosted_regional",
			"https://ph-warehouse.s3.us-east-1.amazonaws.com/file_uploads/x.csv",
		],
		["virtual_hosted_dashed_region", "https://ph-warehouse.s3-us-west-2.amazonaws.com/x.csv"],
		["virtual_hosted_dualstack", "https://ph-warehouse.s3.dualstack.us-east-1.amazonaws.com/x.csv"],
		["path_style_global", "https://s3.amazonaws.com/ph-warehouse/x.csv"],
		[
			"path_style_regional",
			"https://s3.us-east-1.amazonaws.com/ph-warehouse/file_uploads/team_*/*/*.csv",
		],
		["gcs_virtual_hosted", "https://ph-warehouse.storage.googleapis.com/x.csv"],
		["gcs_path_style", "https://storage.googleapis.com/ph-warehouse/x.csv"],
		[
			"configured_bucket_domain",
			"https://warehouse-files.posthog.example/file_uploads/team_2/x.csv",
		],
		// Buckets other than the warehouse one are just as reachable.
		["object_storage_bucket", "https://s3.us-east-1.amazonaws.com/ph-objects/exports/x.csv"],
		["session_replay_bucket", "https://ph-replay.s3.eu-central-1.amazonaws.com/x.json"],
		[
			"clickhouse_backups_bucket",
			"https://s3.us-east-1.amazonaws.com/ph-ch-backups/db/table/full-x/",
		],
		[
			"identity_matching_bucket",
			"https://ph-identity-matching.s3.us-east-1.amazonaws.com/x.parquet",
		],
		[
			"web_analytics_bucket",
			"https://ph-web-analytics.s3.us-east-1.amazonaws.com/team_1/data.native",
		],
		[
			"query_log_archive_bucket",
			"https://ph-query-log-archive.s3.amazonaws.com/day=2026-01-01/data.parquet",
		],
		[
			"batch_export_staging_bucket",
			"https://ph-batch-export-staging.s3.us-east-1.amazonaws.com/some-run/export_0.arrow",
		],
	])("test_rejects_urls_that_address_posthog_storage %s", async (_name, url) => {
		expect(await validateWarehouseTableUrlPattern(url, policy())).toContain("internal storage");
	});

	it("test_rejects_a_bucket_url_that_diverges_from_datawarehouse_bucket", async () => {
		// BUCKET_URL, an s3:// URI, names its own bucket.
		const url = "https://ph-modeling-storage.s3.us-east-1.amazonaws.com/team_1_model_x/modeling/y";
		expect(
			await validateWarehouseTableUrlPattern(url, policy(PUBLIC_IP, ["s3://ph-modeling-storage"])),
		).toContain("internal storage");
	});

	it.each([
		["brace_expansion", "https://s3.us-east-1.amazonaws.com/{ph-warehouse,acme}/x.csv"],
		["wildcard", "https://s3.us-east-1.amazonaws.com/ph-*/x.csv"],
	])("test_rejects_a_glob_in_the_bucket_position %s", async (_name, url) => {
		expect(await validateWarehouseTableUrlPattern(url, policy())).toContain("bucket name");
	});

	it.each([
		[
			"customer_virtual_hosted",
			"https://acme-exports.s3.us-east-1.amazonaws.com/warehouse/*.parquet",
		],
		["customer_path_style", "https://s3.us-east-1.amazonaws.com/acme-exports/warehouse/*.parquet"],
		// One of the deployment's bucket names as a key prefix in someone else's bucket is theirs.
		["our_bucket_name_as_a_key_prefix", "https://acme-exports.s3.amazonaws.com/ph-warehouse/*.csv"],
		["non_storage_host", "https://files.acme.example/exports/*.csv"],
		// Percent-encoding is fine in the key; only a path-style URL's bucket refuses it.
		[
			"percent_encoding_in_the_key",
			"https://s3.us-east-1.amazonaws.com/acme-exports/my%20file.csv",
		],
	])("test_allows_a_customers_own_bucket %s", async (_name, url) => {
		expect(await validateWarehouseTableUrlPattern(url, policy())).toBeNull();
	});

	it.each([
		[
			"path_style_encoded_slash_in_bucket_position",
			"https://s3.us-east-1.amazonaws.com/ph-warehouse%2Ffile_uploads/team_2/x.csv",
		],
		[
			"path_style_encoded_char_in_bucket_position",
			"https://s3.us-east-1.amazonaws.com/acme%2dexports/x.csv",
		],
		// Decoded, this is an owned bucket the undecoded string doesn't match.
		[
			"encoded_first_character_of_an_owned_bucket",
			"https://s3.us-east-1.amazonaws.com/%70h-warehouse/x.parquet",
		],
	])("test_rejects_percent_encoding_in_the_bucket_position %s", async (_name, url) => {
		expect(await validateWarehouseTableUrlPattern(url, policy())).toContain("percent-encoded");
	});

	it.each([
		["dot_segment_as_bucket", "https://s3.us-east-1.amazonaws.com/./ph-warehouse/x.csv"],
		["dot_dot_segment_as_bucket", "https://s3.us-east-1.amazonaws.com/../ph-warehouse/x.csv"],
		// A client that resolves ".." first would reach ph-warehouse, not attacker.
		[
			"dot_dot_segment_later_in_the_path",
			"https://s3.us-east-1.amazonaws.com/attacker/../ph-warehouse/x.csv",
		],
	])("test_rejects_dot_segments_in_the_path %s", async (_name, url) => {
		expect(await validateWarehouseTableUrlPattern(url, policy())).toContain("'.' or '..'");
	});

	it("test_allows_a_dot_within_a_path_segment", async () => {
		const url = "https://s3.us-east-1.amazonaws.com/acme-exports/reports/q1.2026/data.csv";
		expect(await validateWarehouseTableUrlPattern(url, policy())).toBeNull();
	});

	it.each([
		["metadata_domain", "https://metadata.google.internal/computeMetadata/v1/"],
		["internal_tld_suffix", "https://data.corp/team_1/x.csv"],
		["kubernetes_service_suffix", "https://minio.storage.svc.cluster.local/team_1/x.csv"],
		// `\` before `@` is authority to Python's parser and a path separator to the client that connects.
		["authority_bypass_backslash", "https://acme-exports.s3.amazonaws.com\\@169.254.169.254/x.csv"],
		[
			"authority_bypass_encoded_backslash",
			"https://acme-exports.s3.amazonaws.com%5c@169.254.169.254/x.csv",
		],
	])("test_rejects_ssrf_targets_gained_from_the_shared_url_validator %s", async (_name, url) => {
		// All refused before any lookup.
		const resolve = dns();
		expect(await validateWarehouseTableUrlPattern(url, policy(resolve))).not.toBeNull();
		expect(resolve.asked).toEqual([]);
	});

	it("test_rejects_a_private_ip_literal", async () => {
		const resolve = dns();
		expect(
			await validateWarehouseTableUrlPattern("https://10.0.0.5/team_1/x.csv", policy(resolve)),
		).toBe("Private IP address not allowed");
		expect(resolve.asked).toEqual([]);
	});

	it("test_rejects_a_hostname_that_resolves_to_a_private_ip", async () => {
		const resolve = dns({ "internal-alias.example": ["10.0.0.5"] });
		expect(
			await validateWarehouseTableUrlPattern(
				"https://internal-alias.example/x.csv",
				policy(resolve),
			),
		).toBe("Disallowed target IP: 10.0.0.5");
	});
});

describe("TestTable", () => {
	it.each([
		["http_scheme", "http://example.com/path/*.csv", "URL pattern must use https."],
		["s3_scheme", "s3://bucket/path/*.parquet", "URL pattern must use https."],
		["localhost", "https://localhost/path/*.csv", "Local/Loopback host not allowed"],
		["literal_ipv4_loopback", "https://127.0.0.1/path/*.csv", "Local/Loopback host not allowed"],
		["literal_ipv4_linklocal", "https://169.254.169.254/path/*.csv", "Local/metadata host"],
		// IP literals, judged without a lookup.
		[
			"literal_ipv6_mapped_loopback",
			"https://[::ffff:127.0.0.1]/path/*.csv",
			"Private IP address not allowed",
		],
		[
			"literal_ipv6_6to4_loopback",
			"https://[2002:7f00:1::]/path/*.csv",
			"Private IP address not allowed",
		],
	])("test_create_columns_blocks_unsafe_url_patterns %s", async (_name, url, expected) => {
		expect(await validateWarehouseTableUrlPattern(url, policy(dns()))).toBe(expected);
	});

	it.each([
		[
			"nip_io_loopback",
			"https://127.0.0.1.nip.io/latest/meta-data/",
			["127.0.0.1"],
			"Disallowed target IP",
		],
		// A name, so judged by what it resolves to.
		[
			"sslip_io_linklocal",
			"https://169.254.169.254.sslip.io/latest/meta-data/",
			["169.254.169.254"],
			"Disallowed target IP",
		],
		[
			"custom_dns_rebinding",
			"https://evil.attacker.com/path/*.csv",
			["10.0.0.1"],
			"Disallowed target IP",
		],
		[
			"mixed_results_one_internal",
			"https://sneaky.example.com/path/*.csv",
			["93.184.216.34", "192.168.1.1"],
			"Disallowed target IP",
		],
		[
			"unresolvable_hostname",
			"https://does-not-exist.invalid/path/*.csv",
			[],
			"Could not resolve host",
		],
	])(
		"test_create_columns_blocks_dns_resolved_internal_ips %s",
		async (_name, url, answers, expected) => {
			const resolve: Resolve = async () => answers;
			expect(await validateWarehouseTableUrlPattern(url, policy(resolve))).toContain(expected);
		},
	);

	it("test_update_table_blocks_unsafe_url_patterns", async () => {
		expect(
			await validateWarehouseTableUrlPattern("https://127.0.0.1/latest/meta-data/", policy()),
		).toContain("Local/Loopback host not allowed");
	});

	it("test_create_table_with_internal_bucket_url and test_update_table_url_pattern_to_internal_bucket", async () => {
		const own = { ownBuckets: [], ownStorageDomains: ["somedomain.com"], resolve: PUBLIC_IP };
		expect(
			await validateWarehouseTableUrlPattern("https://somedomain.com/some/path.pqt", own),
		).toBe(OWN_STORAGE_MESSAGE);
	});

	it("test_update_cannot_repoint_a_table_that_reads_with_the_node_role: its path-style target", async () => {
		const url = "https://s3.us-east-1.amazonaws.com/ph-warehouse/file_uploads/team_*/*.csv";
		expect(await validateWarehouseTableUrlPattern(url, policy())).toBe(OWN_STORAGE_MESSAGE);
	});
});

describe("R2, where a Plovent deployment's own buckets are", () => {
	const account = "0123456789abcdef0123456789abcdef";

	it.each([
		["path style", `https://${account}.r2.cloudflarestorage.com/ph-warehouse/x.parquet`],
		["virtual hosted", `https://ph-warehouse.${account}.r2.cloudflarestorage.com/x.parquet`],
		["EU path style", `https://${account}.eu.r2.cloudflarestorage.com/ph-warehouse/x.parquet`],
		["EU virtual hosted", `https://ph-warehouse.${account}.eu.r2.cloudflarestorage.com/x.parquet`],
	])("refuses an own bucket, %s", async (_name, url) => {
		expect(await validateWarehouseTableUrlPattern(url, policy())).toBe(OWN_STORAGE_MESSAGE);
	});

	it("checks a path-style bucket as S3's, and allows another bucket", async () => {
		expect(
			await validateWarehouseTableUrlPattern(
				`https://${account}.eu.r2.cloudflarestorage.com/../ph-warehouse/x`,
				policy(),
			),
		).toContain("'.' or '..'");
		expect(
			await validateWarehouseTableUrlPattern(
				`https://${account}.r2.cloudflarestorage.com/acme/*.parquet`,
				policy(),
			),
		).toBeNull();
	});
});

describe("read as Python reads it (each answer PostHog's code's, under Python 3.14.7)", () => {
	it.each([
		// `;x` is a path parameter only in the last segment, so the dot segment is still seen.
		[
			"https://s3.amazonaws.com/acme;x/../y.csv",
			"The path in a URL pattern can't contain '.' or '..' segments.",
		],
		// The storage domain is looked for anywhere in the URL.
		["https://evil.example/?u=warehouse-files.posthog.example", OWN_STORAGE_MESSAGE],
		["https://s3.amazonaws.com//ph-warehouse/x.csv", OWN_STORAGE_MESSAGE],
		["https://PH-WAREHOUSE.s3.amazonaws.com/x.csv", OWN_STORAGE_MESSAGE],
		["https://ph-warehouse.s3.amazonaws.com./x.csv", OWN_STORAGE_MESSAGE],
		// Bucket names are lower case, so this is no bucket of the deployment's.
		["https://s3.amazonaws.com/PH-WAREHOUSE/x.csv", null],
		["https://a.b.ph-warehouse.s3.amazonaws.com/x", null],
		["https://acme.\nexample/x.csv", null],
		["https://user:pw@acme.example/x.csv", null],
		["", null],
		["https:///x.csv", "URL pattern must include a valid hostname."],
		["https:acme.example/x", "URL pattern must include a valid hostname."],
		["https://acme.example/%5Cx", "Invalid URL: ambiguous authority"],
		// Python's parser raises, and PostHog with it; Plovent refuses the URL.
		["https://[1.2.3.4]/x", "Invalid URL"],
		["https://[::1/x", "Invalid URL"],
		["https://[fe80::1%25eth0]/x", "Private IP address not allowed"],
		["https://[64:ff9b::7f00:1]/x", "Private IP address not allowed"],
		["https://[3fff::1]/x", "Private IP address not allowed"],
		["https://[fec0::1]/x", null],
		["https://192.0.0.9/x", null],
		["https://100.64.0.1/x", "Private IP address not allowed"],
		["https://ｅｖｉｌ．ｃｏｒｐ/x", "Internal domain pattern blocked: .corp"],
		["https://１２７．０．０．１/x", "Local/Loopback host not allowed"],
		["https://-bad.example/x", "Could not resolve host"],
		["https://foo_bar.example/x", null],
	])("%j", async (url, expected) => {
		expect(await validateWarehouseTableUrlPattern(url, policy())).toBe(expected);
	});

	it("names a disallowed address as Python prints it", async () => {
		const resolve = dns({ "mapped.example": ["::ffff:7f00:1"] });
		expect(
			await validateWarehouseTableUrlPattern("https://mapped.example/x", policy(resolve)),
		).toBe("Disallowed target IP: ::ffff:127.0.0.1");
	});

	it("parses and judges addresses as ipaddress does", () => {
		expect(parseIpAddress("010.0.0.1")).toBeNull();
		expect(parseIpAddress("1:2:3:4:5:6:7:8:9")).toBeNull();
		const v6 = parseIpAddress("2001:0db8:0000:0000:0000:0000:0000:0001");
		expect(v6 && formatIpAddress(v6)).toBe("2001:db8::1");
		const sixToFour = parseIpAddress("2002:c000:204::1");
		expect(sixToFour && isInternalIp(sixToFour)).toBe(true);
		const google = parseIpAddress("2606:4700::1111");
		expect(google && isInternalIp(google)).toBe(false);
	});
});
