import { useEffect, useRef } from "react";
import { CloudflareLogo } from "./cloudflare-logo.tsx";

/**
 * An illustration of a site event passing through Cloudflare and appearing as a conversion.
 * It plays once when it comes into view. The final frame is also the static illustration.
 */
export function HeroProduct() {
	const scene = useRef<HTMLElement>(null);

	useEffect(() => {
		const element = scene.current;
		if (!element || typeof IntersectionObserver === "undefined") return;
		const threshold = 0.4;
		const observer = new IntersectionObserver(
			(entries) => {
				if (!entries.some((entry) => entry.intersectionRatio >= threshold)) return;
				element.dataset.playing = "";
				observer.disconnect();
			},
			{ threshold },
		);
		observer.observe(element);
		return () => observer.disconnect();
	}, []);

	return (
		<figure
			ref={scene}
			aria-label="How Plovent measures conversions"
			className="hero-product hero-flow"
		>
			<div aria-hidden="true" className="hero-flow-diagram">
				<div className="hero-flow-stage">
					<div className="hero-flow-art">
						<div className="hero-flow-window">
							<span className="hero-flow-window-bar" />
							<span className="hero-flow-event" />
							<span className="hero-flow-line" />
							<span className="hero-flow-line" />
						</div>
					</div>
					<span>Your site</span>
				</div>
				<div className="hero-flow-track">
					<span className="hero-flow-packet" />
				</div>
				<div className="hero-flow-stage">
					<div className="hero-flow-art">
						<div className="hero-flow-core">
							<CloudflareLogo height={23} />
						</div>
					</div>
					<span>Your Cloudflare</span>
				</div>
				<div className="hero-flow-track hero-flow-track-out">
					<span className="hero-flow-packet" />
				</div>
				<div className="hero-flow-stage">
					<div className="hero-flow-art">
						<div className="hero-flow-chart">
							<span />
							<span />
							<span />
							<span />
						</div>
					</div>
					<span>Conversions</span>
				</div>
			</div>
			<figcaption className="sr-only">
				An event from your site lands in your Cloudflare account. Plovent counts it toward the
				conversion goal.
			</figcaption>
		</figure>
	);
}
