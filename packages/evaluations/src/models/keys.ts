/**
 * The rules a provider key meets before any provider sees it: how a key is
 * shown once stored (`mask_key_value`, posthog/models/utils.py at
 * 019dfc5109), the key formats the API refuses outright, with its messages
 * (`LLMProviderKeySerializer.validate_api_key`,
 * products/ai_observability/backend/api/provider_keys.py), and which form
 * field a live check's failure belongs to there (`_validation_error_field`).
 */

import { errorFieldForValidationMessage as azureErrorField } from "./azure.ts";
import {
	errorFieldForValidationMessage as compatibleErrorField,
	KNOWN_COMPATIBLE_BASE_URLS,
} from "./openai-compatible.ts";

/**
 * A key as reads show it: its first four characters and last four
 * (`sk-t...2345`), or all of it masked when it is shorter than sixteen, so a
 * short key is not half shown.
 */
export function maskKeyValue(value: string): string {
	const characters = [...value];
	if (characters.length < 16) return "********";
	return `${characters.slice(0, 4).join("")}...${characters.slice(-4).join("")}`;
}

const hostOf = (url: string | null | undefined): string | null => {
	if (!url) return null;
	try {
		return new URL(url).hostname.toLowerCase();
	} catch {
		return null;
	}
};

/**
 * Why a key's format is refused for its provider, or null where it is not:
 * OpenAI's keys start `sk-`, Anthropic's `sk-ant-`, and Zeabur AI Hub's
 * `sk-` (an `openai_compatible` key at Zeabur's base URL here, where PostHog
 * has a `zeabur` provider). The other providers' keys have no standard
 * prefix.
 */
export function keyPrefixError(
	provider: string,
	apiKey: string,
	baseUrl?: string | null,
): string | null {
	if (provider === "openai") {
		if (!apiKey.startsWith("sk-") && !apiKey.startsWith("sk-proj-"))
			return "Invalid OpenAI API key format. Key should start with 'sk-' or 'sk-proj-'.";
	} else if (provider === "anthropic") {
		if (!apiKey.startsWith("sk-ant-"))
			return "Invalid Anthropic API key format. Key should start with 'sk-ant-'.";
	} else if (provider === "openai_compatible") {
		const zeabur = hostOf(KNOWN_COMPATIBLE_BASE_URLS.zeabur);
		if (zeabur !== null && hostOf(baseUrl) === zeabur && !apiKey.startsWith("sk-"))
			return "Invalid Zeabur AI Hub API key format. Key should start with 'sk-'.";
	}
	return null;
}

/**
 * The form field a live key check's failure belongs to, or null where it is
 * unattributed: Azure's and an OpenAI-compatible key's may be their
 * endpoint's fault, not the key's. A caller that must name a field falls
 * back to `api_key`.
 */
export function validationErrorField(
	provider: string,
	errorMessage: string | null | undefined,
): string | null {
	if (provider === "azure_openai") return azureErrorField(errorMessage);
	if (provider === "openai_compatible") return compatibleErrorField(errorMessage);
	return null;
}
