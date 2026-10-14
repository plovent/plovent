// Ported from PostHog (MIT, (c) PostHog Inc.), commit
// 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a: posthog-js
// packages/browser/src/__tests__/extensions/replay/external/test_data/header-cases.ts.
// Shared header fixtures for network-wrapper invariant tests: the fetch and XHR wrappers' specs.

// Headers PostHog redacts from the recording via HEADER_DENY_LIST
// in src/replay/network-config.ts. The invariant: the
// wrapper must redact them in the recording but NEVER strip them
// from the actual outgoing request to the server.
export const sensitiveHeaderCases = [
	["x-csrf-token", "r_lIDFH3NdoomvNNKK5SWHg3KFOpWvnARWDvvi_TbwY"],
	["x-csrftoken", "django-style-csrf"],
	["x-xsrf-token", "angular-style-xsrf"],
	["authorization", "Bearer abc123"],
	["x-api-key", "sk-test-1234"],
] as const;

// CSRF subset, for double-wrap tests and the playwright cross-browser
// sweep where the full sensitive set adds little extra coverage.
export const csrfHeaderCases = [
	["x-csrf-token", "r_lIDFH3NdoomvNNKK5SWHg3KFOpWvnARWDvvi_TbwY"],
	["x-csrftoken", "django-style-csrf"],
	["x-xsrf-token", "angular-style-xsrf"],
] as const;

// Ordinary (non-deny-listed) headers. Asserted to also pass through
// unchanged — but NOT load-bearing for the deny-list bug being guarded.
export const unaffectedHeaderCases = [
	["cache-control", "no-cache"],
	["pragma", "no-cache"],
] as const;
