import { Text } from "@plovent/ui";

import { Mono } from "./cards.tsx";

/** A page as one arm of a change shows it, at a viewport: by its URL, or the key it's kept by. */
export interface Shot {
	viewport: "desktop" | "mobile";
	arm: "control" | "variant";
	variant: string | null;
	key: string | null;
	url: string | null;
	alt: string | null;
}

const isHttps = (url: string | null): url is string => url?.startsWith("https://") === true;

/**
 * Screenshots of a change, two a row (one on a narrow screen), each named by
 * its arm and viewport: an image where it has an `https:` URL, opening whole
 * apart from the app; else the key it's kept by, as text.
 */
export function Screenshots({ shots }: { shots: readonly Shot[] }) {
	return (
		<div className="grid grid-cols-2 gap-4 max-md:grid-cols-1">
			{shots.map((shot) => {
				const label = `${shot.arm === "control" ? "Control" : (shot.variant ?? "Variant")}, ${shot.viewport}`;
				return (
					<figure
						key={`${shot.arm}:${shot.variant ?? ""}:${shot.viewport}:${shot.key ?? shot.url}`}
						className="flex min-w-0 flex-col gap-1"
					>
						{isHttps(shot.url) ? (
							<a href={shot.url} target="_blank" rel="noopener noreferrer">
								<img
									src={shot.url}
									alt={shot.alt ?? label}
									loading="lazy"
									className="w-full rounded-md border border-kumo-line"
								/>
							</a>
						) : (
							<Text variant="small" tone="muted">
								Kept as <Mono>{shot.key ?? "no key"}</Mono>
							</Text>
						)}
						<figcaption className="text-sm text-kumo-subtle">{label}</figcaption>
					</figure>
				);
			})}
		</div>
	);
}
