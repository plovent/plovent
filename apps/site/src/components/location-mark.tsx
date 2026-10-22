/**
 * Where a deployment's data is kept, as a mark: a globe for anywhere, the
 * United States in its outline with its flag poured in (geoglyph, MIT,
 * flags from flag-icons), and the EU's circle of twelve stars, which
 * geoglyph, being countries, has no outline for.
 */

import { GlobeHemisphereWestIcon } from "@phosphor-icons/react/ssr";
import { Glyph } from "geoglyph/react";
import usFlag from "geoglyph/flag/us";
import usShape from "geoglyph/shape/us";

/** A five-pointed star, its centre at the origin, its points one unit out. */
const STAR = (() => {
	const points = Array.from({ length: 10 }, (_, i) => {
		const angle = (Math.PI / 5) * i - Math.PI / 2;
		const radius = i % 2 === 0 ? 1 : 0.382;
		return `${(Math.cos(angle) * radius).toFixed(3)},${(Math.sin(angle) * radius).toFixed(3)}`;
	});
	return `M${points.join("L")}Z`;
})();

/** The EU's twelve stars in a circle on its blue, as a disc the size of a letter. */
function EuStars() {
	return (
		<svg className="size-7 flex-none" viewBox="-12 -12 24 24" aria-hidden="true" focusable="false">
			<circle className="fill-brand-eu-blue" r="12" />
			{Array.from({ length: 12 }, (_, i) => {
				const angle = (Math.PI / 6) * i;
				return (
					<path
						key={angle}
						className="fill-brand-eu-gold"
						d={STAR}
						transform={`translate(${(Math.sin(angle) * 7.4).toFixed(2)} ${(-Math.cos(angle) * 7.4).toFixed(2)}) scale(1.75)`}
					/>
				);
			})}
		</svg>
	);
}

export function LocationMark({ location }: { location: "auto" | "eu" | "us" }) {
	switch (location) {
		case "auto":
			return (
				<GlobeHemisphereWestIcon size={28} className="flex-none text-muted" aria-hidden="true" />
			);
		case "eu":
			return <EuStars />;
		case "us":
			// The outline is wide and short: drawn across 2.5rem, it stands about as tall as the others.
			return <Glyph shape={usShape} flag={usFlag} size="2.5rem" className="flex-none" />;
	}
}
