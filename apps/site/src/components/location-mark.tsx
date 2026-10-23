/**
 * Where a deployment's data is kept, as a mark: a globe for anywhere, and
 * each region in its outline with its flag poured in (geoglyph, MIT, flags
 * from flag-icons). Oceania wears the Pacific Community's; Asia-Pacific has
 * no flag, so its outline is drawn in ink.
 */

import { GlobeHemisphereWestIcon } from "@phosphor-icons/react/ssr";
import euFlag from "geoglyph/flag/eu";
import pcFlag from "geoglyph/flag/pc";
import usFlag from "geoglyph/flag/us";
import { Glyph } from "geoglyph/react";
import euShape from "geoglyph/shape/eu";
import pcShape from "geoglyph/shape/pc";
import usShape from "geoglyph/shape/us";

import { asiaPacificShape } from "./asia-pacific-shape.ts";

/** The places a mark is drawn for: the install form's locations (features/start/journey.ts). */
export type MarkedLocation = "auto" | "eu" | "us" | "apac" | "oc";

export function LocationMark({ location }: { location: MarkedLocation }) {
	switch (location) {
		case "auto":
			return (
				<GlobeHemisphereWestIcon size={28} className="flex-none text-muted" aria-hidden="true" />
			);
		case "eu":
			return <Glyph shape={euShape} flag={euFlag} size="2.25rem" className="flex-none" />;
		// The outlines are wide and short: drawn across 2.5rem, they stand about as tall as the others.
		case "us":
			return <Glyph shape={usShape} flag={usFlag} size="2.5rem" className="flex-none" />;
		case "apac":
			return <Glyph shape={asiaPacificShape} size="2.25rem" className="flex-none text-ink" />;
		// Its islands spread it wide around Australia: drawn across 3rem, Australia still reads.
		case "oc":
			return <Glyph shape={pcShape} flag={pcFlag} size="3rem" className="flex-none" />;
	}
}
