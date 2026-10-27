/**
 * The switch Cloudflare's consent leaves off: making tokens is one of its
 * "Sensitive scopes", off until the person switches it on, and an install
 * can't go on without it. Drawn as Cloudflare's screen draws it, in its
 * words, the switch going on once it's seen, so it's known on sight there.
 */

import { ShieldWarningIcon } from "@phosphor-icons/react/ssr";
import { useEffect, useRef } from "react";

export function SensitiveSwitch() {
	const drawn = useRef<HTMLDivElement>(null);
	// Switched on once seen, a beat after, so the eye catches it moving.
	useEffect(() => {
		const element = drawn.current;
		if (!element) return;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const seen = new IntersectionObserver(
			([entry]) => {
				if (!entry?.isIntersecting) return;
				seen.disconnect();
				timer = setTimeout(() => {
					element.dataset.on = "";
				}, 500);
			},
			{ threshold: 0.8 },
		);
		seen.observe(element);
		return () => {
			seen.disconnect();
			clearTimeout(timer);
		};
	}, []);
	return (
		<figure className="m-0 grid gap-space-xs">
			<figcaption className="text-small text-muted">
				On Cloudflare&apos;s screen, switch this on
				<span className="sr-only">: Account API Tokens Write, under Sensitive scopes</span>
			</figcaption>
			<div
				ref={drawn}
				className="sensitive-switch rounded-corner border border-line bg-page"
				aria-hidden="true"
			>
				<div className="flex items-center gap-space-s border-b border-line px-space-m py-space-s">
					<ShieldWarningIcon size={16} weight="fill" className="text-warn" />
					<span className="text-small font-medium text-ink">Sensitive scopes</span>
					<span className="text-small text-muted">1 permission</span>
				</div>
				<div className="flex items-center justify-between gap-space-m px-space-m py-space-s">
					<span className="grid">
						<span className="text-small text-ink">Account API Tokens Write</span>
						<span className="text-micro text-muted">Grants write access to account API Tokens</span>
					</span>
					<span className="sensitive-switch-track">
						<span className="sensitive-switch-thumb" />
					</span>
				</div>
			</div>
		</figure>
	);
}
