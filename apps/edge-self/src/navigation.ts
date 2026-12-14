/**
 * A browser opening a page, as against a script, an SDK or `curl` asking:
 * what the auth Worker may claim (app-page.ts), and what the main module
 * leaves to the rest of the Worker (index.ts). A module of its own, so the
 * main module tells one without loading the app's page code.
 */
export const opensPage = (headers: Headers) =>
	headers.get("sec-fetch-dest") === "document" ||
	(!headers.has("sec-fetch-dest") && (headers.get("accept") ?? "").includes("text/html"));
