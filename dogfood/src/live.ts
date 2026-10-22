/**
 * Where `--target` points: a real deployment's MCP endpoint, checked before
 * any token is sent to it. Pure.
 */

/** Hosts a token may reach over plain HTTP: this machine's, as `pnpm dogfood:serve` serves. */
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The MCP endpoint a `--target` names: the deployment's origin (its
 * `/v0/mcp` then), or the endpoint itself. Refused: anything but https,
 * except on this machine; and a URL carrying a user, a password, a query or
 * a fragment, which is where a secret would ride along unseen and be
 * printed with it.
 */
export function liveMcpUrl(target: string): string {
	let url: URL;
	try {
		url = new URL(target);
	} catch {
		throw new Error("--target: a URL, such as https://plovent.example.com");
	}
	const local = LOOPBACK.has(url.hostname);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && local))
		throw new Error(
			`--target: https only (or http on 127.0.0.1 or localhost), not ${url.protocol}//${url.host}`,
		);
	if (url.username !== "" || url.password !== "")
		throw new Error("--target: no user or password in the URL; the token goes in --token-file");
	if (url.search !== "" || url.hash !== "")
		throw new Error("--target: no query or fragment in the URL");
	const path = url.pathname.replace(/\/+$/, "");
	return `${url.origin}${path === "" ? "/v0/mcp" : path}`;
}
