import { createFileRoute } from "@tanstack/react-router";

import {
	freshFor,
	fromMetNorway,
	type LocalWeather,
	MET_AGENT,
	metUrl,
	placeOf,
} from "../../lib/met-weather.ts";

/** Nothing to say: the page keeps the sky of its own clock. */
const none = () => new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });

/** The Worker's cache at this location, where there is one. */
function edgeCache(): Cache | undefined {
	try {
		return (caches as unknown as { default?: Cache }).default;
	} catch {
		return undefined;
	}
}

/** MET Norway's forecast for a place, kept at this location until it expires. */
async function weatherAt(place: { latitude: number; longitude: number }): Promise<LocalWeather> {
	const cache = edgeCache();
	const key = new Request(`https://weather.invalid/${place.latitude},${place.longitude}`);
	const kept = await cache?.match(key);
	if (kept) return (await kept.json()) as LocalWeather;
	const response = await fetch(metUrl(place), {
		headers: { "User-Agent": MET_AGENT, Accept: "application/json" },
		signal: AbortSignal.timeout(3000),
	});
	if (!response.ok) throw new Error("Weather provider unavailable");
	const now = Date.now();
	const weather = fromMetNorway(await response.json(), now);
	await cache?.put(
		key,
		Response.json(weather, {
			headers: {
				"Cache-Control": `public, max-age=${freshFor(response.headers.get("Expires"), now)}`,
			},
		}),
	);
	return weather;
}

/**
 * The weather where the visitor is, for the sky in the hero and the logo
 * (lib/orb-weather.ts): the place Cloudflare gives the request, rounded to
 * about ten kilometres, and MET Norway's forecast for it. It takes nothing
 * from the request but that, so it fetches no address a caller could choose,
 * and the visitor's browser reaches no service but this site.
 */
export const Route = createFileRoute("/api/weather")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const place = placeOf((request as Request & { cf?: unknown }).cf);
				if (!place) return none();
				try {
					return Response.json(
						{ place, weather: await weatherAt(place) },
						// The visitor's own: their place is in it.
						{ headers: { "Cache-Control": "private, max-age=600" } },
					);
				} catch {
					return none();
				}
			},
		},
	},
});
