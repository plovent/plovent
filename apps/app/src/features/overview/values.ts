import type { WebStats } from "@plovent/api/schema";
import type * as v from "valibot";

export type WebBreakdown = v.InferInput<typeof WebStats>["breakdown"];

const regions = new Intl.DisplayNames(["en"], { type: "region" });
const languages = new Intl.DisplayNames(["en"], { type: "language" });

/** A country code's flag, from its two regional indicator letters. */
const flag = (code: string) =>
	/^[A-Z]{2}$/.test(code)
		? String.fromCodePoint(...[...code].map((c) => 0x1f1a5 + c.charCodeAt(0)))
		: "";

const named = (format: Intl.DisplayNames, code: string) => {
	try {
		return format.of(code) ?? code;
	} catch {
		return code;
	}
};

/**
 * A breakdown value as a person reads it: a country by its name and flag, a
 * language by its name, a city with its country, and nothing said as such.
 */
export function label(
	by: WebBreakdown,
	value: string | number | null | ReadonlyArray<string | number | null>,
): string {
	if (Array.isArray(value)) {
		const parts = value.filter((part) => part !== null && part !== "").map(String);
		if (by === "city" && parts.length > 1) {
			const [country = "", ...rest] = parts;
			return `${flag(country)} ${rest.at(-1)}, ${named(regions, country)}`.trim();
		}
		return parts.join(", ") || "Unknown";
	}
	if (value === null || value === "") return by.includes("referring") ? "Direct" : "Unknown";
	const text = String(value);
	if (by === "country") return `${flag(text)} ${named(regions, text)}`.trim();
	if (by === "language") return named(languages, text.replace(/-$/, ""));
	return text;
}
