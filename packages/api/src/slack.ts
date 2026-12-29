/** Slack OAuth grants one incoming webhook per approved channel. Keep the
 * URL only inside existing encrypted destination inputs. Removing the last
 * destination for a channel also removes access to its credential. */
import { SLACK_WEBHOOK_TEMPLATE_ID, type StoredHogFunction } from "@plovent/destinations";
import { destinationRequestOf, openedConfigs } from "./alertdestinations.ts";
import { invalid, notConfigured } from "./errors.ts";
import type { DestinationsDeps } from "./hogfunctions.ts";

export type SlackChannel = { workspace: number; channel: string };
async function fingerprint(url: string) {
	const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url));
	return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function channelIndex(
	deps: DestinationsDeps,
	configs: ReadonlyMap<string, Record<string, unknown> | null>,
) {
	const byURL = new Map<string, SlackChannel>();
	if (!deps.object.slackChannels) return byURL;
	const urls = new Map<string, string>();
	for (const config of configs.values()) {
		const url = config?.webhook_url;
		if (typeof url === "string" && url.startsWith("https://hooks.slack.com/services/"))
			urls.set(await fingerprint(url), url);
	}
	if (!urls.size) return byURL;
	for (const entry of await deps.object.slackChannels([...urls.keys()])) {
		const url = urls.get(entry.fingerprint);
		if (url) byURL.set(url, { workspace: entry.workspace, channel: entry.channel });
	}
	return byURL;
}

export async function connectedSlack(
	deps: DestinationsDeps,
	functions: readonly unknown[],
	target: SlackChannel,
) {
	const candidates = (functions as StoredHogFunction[]).filter(
		(fn) =>
			!fn.deleted &&
			fn.type === "internal_destination" &&
			fn.template_id === SLACK_WEBHOOK_TEMPLATE_ID,
	);
	const channels = await channelIndex(deps, await openedConfigs(candidates, deps.box));
	for (const [url, at] of channels)
		if (at.workspace === target.workspace && at.channel === target.channel) return url;
	throw invalid(
		"invalid_value",
		"Connect this Slack channel to an alert in this project first.",
		"slack_channel_id",
	);
}

export async function installSlack(deps: DestinationsDeps, code: string) {
	const app = deps.slack;
	if (!app || !deps.object.registerSlack || !deps.box)
		throw notConfigured("Slack needs an OAuth app and encrypted destinations.");
	const failed = () =>
		invalid("invalid_value", "Slack did not authorize a channel. Connect again from the alert.");
	if (!code || code.length > 2048) throw failed();
	let grant: {
		ok?: boolean;
		team?: { id?: string };
		incoming_webhook?: { channel_id?: string; url?: string };
	};
	try {
		const response = await deps.fetch("https://slack.com/api/oauth.v2.access", {
			method: "POST",
			redirect: "error",
			headers: {
				authorization: "Basic " + btoa(app.clientId + ":" + app.clientSecret),
				"content-type": "application/x-www-form-urlencoded",
			},
			body: new URLSearchParams({ code, redirect_uri: app.redirect }).toString(),
		});
		if (!response.ok) throw failed();
		grant = await response.json();
	} catch {
		throw failed();
	}
	const team = grant?.team?.id;
	const channel = grant?.incoming_webhook?.channel_id;
	const url = grant?.incoming_webhook?.url;
	if (
		grant?.ok !== true ||
		typeof team !== "string" ||
		!/^T[A-Z0-9]+$/.test(team) ||
		typeof channel !== "string" ||
		!/^([CG])[A-Z0-9]+$/.test(channel) ||
		typeof url !== "string"
	)
		throw failed();
	destinationRequestOf({ webhook_url: url }, "slack");
	const workspace = await deps.object.registerSlack(team, channel, await fingerprint(url));
	return { url, workspace, channel };
}
