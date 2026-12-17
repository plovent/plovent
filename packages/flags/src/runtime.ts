/**
 * Whether `/flags` is asked from a client or a server, for flags that are for
 * only one: the request's `evaluation_runtime` if it sent one, then its
 * User-Agent, then headers only a browser sends. Unknown leaves out every
 * flag that is for only one (`detect_evaluation_runtime_from_request` in
 * `rust/feature-flags/src/handler/flags.rs`, and `utils/user_agent.rs`).
 * Plovent's own SDKs name themselves as PostHog's do, `plovent-<name>/<version>`:
 * `plovent-react-native/0.1.0` is a client, as `posthog-react-native/5.4.2` is.
 */

export type Runtime = "all" | "client" | "server";

const SERVER_SDKS = new Set([
	"python",
	"python-mcp",
	"ruby",
	"rails",
	"php",
	"java",
	"go",
	"node",
	"node-mcp",
	"edge",
	"convex",
	"dotnet",
	"aspnetcore",
	"elixir",
	"rs",
	"server",
]);
const CLIENT_SDKS = new Set(["js", "android", "ios", "react-native", "flutter", "kmp", "unity"]);

function fromUserAgent(ua: string | null): Runtime | null {
	if (!ua) return null;
	const prefix = ua.startsWith("posthog-")
		? "posthog-"
		: ua.startsWith("plovent-")
			? "plovent-"
			: null;
	if (prefix) {
		const rest = ua.slice(prefix.length);
		// posthog-ruby's old form: `posthog-ruby3.1.0`.
		if (prefix === "posthog-" && /^ruby\d/.test(rest)) return "server";
		const slash = rest.indexOf("/");
		const name = slash < 0 ? "" : rest.slice(0, slash);
		const version = slash < 0 ? "" : (rest.slice(slash + 1).split(/\s+/)[0] ?? "");
		if (!name || !version) return null;
		if (SERVER_SDKS.has(name)) return "server";
		if (CLIENT_SDKS.has(name)) return "client";
		return null;
	}
	if (/Mozilla\/|Chrome\/|Safari\/|Firefox\/|Edge\//.test(ua)) return "client";
	if (ua.includes("python-requests/") || ua.includes("curl/")) return "server";
	return null;
}

export function runtimeOf(explicit: string | undefined, headers: Headers): Runtime | null {
	if (explicit !== undefined) {
		const lower = explicit.toLowerCase();
		return lower === "client" || lower === "server" ? lower : "all";
	}
	const byAgent = fromUserAgent(headers.get("user-agent"));
	if (byAgent) return byAgent;
	if (
		headers.has("origin") ||
		headers.has("referer") ||
		headers.has("sec-fetch-mode") ||
		headers.has("sec-fetch-site")
	) {
		return "client";
	}
	return null;
}
