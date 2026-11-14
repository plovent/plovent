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
	/** Whose it is: the slot gates' own, kept by the deployment, or a link the requester gave. */
	source?: "plovent" | "requester" | undefined;
}

/** A slot variant's gates' screenshot, served by the deployment on this page's own origin (§5.52). */
const GATES_SHOT = /^\/v0\/slots\/screenshots\/[0-9a-f]{64}\.png$/;

/** Whether a shot is Plovent's own: the slot gates', kept by the deployment and served on this origin. */
const isOwn = (shot: Shot): shot is Shot & { url: string } =>
	shot.url !== null && GATES_SHOT.test(shot.url) && shot.source !== "requester";

/**
 * Screenshots of a change, two a row (one on a narrow screen), each named by
 * its arm and viewport: an image only where it is Plovent's own (a slot
 * variant's gates', on this origin, which the app's `img-src 'self'`
 * allows), opening whole apart from the app; a requester's `https:` link as
 * a link, said to be theirs, never an image that would pass as Plovent's;
 * else the key it's kept by, as text.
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
						{isOwn(shot) ? (
							<a href={shot.url} target="_blank" rel="noopener noreferrer">
								<img
									src={shot.url}
									alt={shot.alt ?? label}
									loading="lazy"
									className="w-full rounded-md border border-kumo-line"
								/>
							</a>
						) : shot.url?.startsWith("https://") ? (
							<Text variant="small" tone="muted">
								The requester's screenshot, unchecked:{" "}
								<a
									href={shot.url}
									target="_blank"
									rel="noopener noreferrer nofollow"
									className="underline"
								>
									{shot.alt ?? "open it"}
								</a>
							</Text>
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
