/**
 * A recording's thumbnail: its most telling moment, a click most came of,
 * rebuilt small by the auth Worker's player (`/recordings/{id}?preview=1`,
 * `apps/auth/player/preview.ts`), and played for a few seconds around it
 * while pointed at or focused. Never on its own: a list of them would move
 * all at once. Where the person asks for less motion, it stays still.
 *
 * Each is a page rebuilt from a recording's blocks, so one is made only as
 * its row nears the screen, a few at a time, and let go once it is far off.
 * The auth Worker frames its pages on its own origin alone, so an app served
 * from another, `pnpm dev`'s, shows a play mark in its place.
 */

import { GlobeIcon, PlayIcon } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";

/** What the preview and this page say to each other, as `postMessage`'s `data.type` (`apps/auth/player/preview.ts`). */
const PREVIEW_MESSAGE = "plovent:preview";
/** How many load at once, and how long one that says nothing holds its turn. */
const AT_ONCE = 3;
const TURN_MS = 15_000;
/** How near the screen a row is when its thumbnail is made. */
const NEAR = "300px";

let loading = 0;
const waiting: Array<() => void> = [];

/** A turn to load, once one is free: `start` is told; what comes back gives it up, or its place in line. */
function takeTurn(start: () => void): () => void {
	let held = false;
	let timer = 0;
	const release = () => {
		const place = waiting.indexOf(begin);
		if (place !== -1) waiting.splice(place, 1);
		if (!held) return;
		held = false;
		clearTimeout(timer);
		loading--;
		waiting.shift()?.();
	};
	const begin = () => {
		held = true;
		loading++;
		timer = window.setTimeout(release, TURN_MS);
		start();
	};
	if (loading < AT_ONCE) begin();
	else waiting.push(begin);
	return release;
}

/** The preview's address, where this page may frame it: null for a player on another origin. */
export function previewUrl(playerUrl: string | null | undefined, origin: string): string | null {
	if (!playerUrl) return null;
	try {
		const url = new URL(playerUrl, origin);
		if (url.origin !== origin) return null;
		url.searchParams.set("preview", "1");
		return url.href;
	} catch {
		return null;
	}
}

/**
 * The thumbnail as a link to its recording, which plays while pointed at.
 * The recording's name beside it is the link a keyboard and a screen reader
 * have, so this one is out of both's way; `focused` plays it from there.
 */
export function ThumbnailLink({
	href,
	focused,
	onOpen,
	onIcon,
}: {
	href: string;
	focused: boolean;
	onOpen: () => void;
	onIcon: (icon: string) => void;
}) {
	const [pointed, setPointed] = useState(false);
	return (
		<a
			href={href}
			onClick={onOpen}
			onAuxClick={onOpen}
			onMouseEnter={() => setPointed(true)}
			onMouseLeave={() => setPointed(false)}
			tabIndex={-1}
			aria-hidden
			className="shrink-0"
		>
			<Thumbnail playerUrl={href} playing={pointed || focused} onIcon={onIcon} />
		</a>
	);
}

function Thumbnail({
	playerUrl,
	playing,
	onIcon,
}: {
	playerUrl: string;
	/** Pointed at, or focused. */
	playing: boolean;
	/** Told the recorded site's icon, once the recording says it. */
	onIcon: (icon: string) => void;
}) {
	const src = previewUrl(playerUrl, location.origin);
	const box = useRef<HTMLSpanElement>(null);
	const frame = useRef<HTMLIFrameElement>(null);
	const done = useRef<() => void>(undefined);
	const heard = useRef(onIcon);
	const [near, setNear] = useState(false);
	const [turn, setTurn] = useState(false);
	const [state, setState] = useState<"loading" | "ready" | "none">("loading");

	useEffect(() => {
		heard.current = onIcon;
	});
	useEffect(() => {
		if (!src || !box.current) return;
		const observer = new IntersectionObserver(
			([entry]) => setNear(entry?.isIntersecting === true),
			{ rootMargin: NEAR },
		);
		observer.observe(box.current);
		return () => observer.disconnect();
	}, [src]);
	useEffect(() => {
		if (!near) return;
		const release = takeTurn(() => setTurn(true));
		done.current = release;
		return () => {
			release();
			setTurn(false);
			setState("loading");
		};
	}, [near]);
	useEffect(() => {
		if (!turn) return;
		const hear = (event: MessageEvent) => {
			if (event.origin !== location.origin || event.source !== frame.current?.contentWindow) return;
			const data = event.data as Record<string, unknown> | null;
			if (data?.type !== PREVIEW_MESSAGE) return;
			setState(data.state === "ready" ? "ready" : "none");
			if (typeof data.icon === "string" && data.icon.startsWith("https://"))
				heard.current(data.icon);
			done.current?.();
		};
		window.addEventListener("message", hear);
		return () => window.removeEventListener("message", hear);
	}, [turn]);
	useEffect(() => {
		if (state !== "ready") return;
		const play = playing && !matchMedia("(prefers-reduced-motion: reduce)").matches;
		frame.current?.contentWindow?.postMessage({ type: PREVIEW_MESSAGE, play }, location.origin);
	}, [state, playing]);

	return (
		<span
			ref={box}
			className="relative flex aspect-video w-36 shrink-0 max-lg:w-28 items-center justify-center overflow-hidden rounded-corner border border-kumo-line bg-kumo-recessed max-sm:w-20"
		>
			<PlayIcon size={18} weight="fill" className="text-kumo-subtle" aria-hidden />
			{src && turn && state !== "none" && (
				// This origin's own page, which runs its own script and fetches as this origin; the
				// recorded page inside it is sandboxed there with no scripts.
				// oxlint-disable-next-line react/iframe-missing-sandbox
				<iframe
					ref={frame}
					src={src}
					title="A moment of the recording"
					tabIndex={-1}
					referrerPolicy="no-referrer"
					className={`pointer-events-none absolute inset-0 size-full border-0 bg-kumo-recessed transition-opacity duration-160 ease-out motion-reduce:transition-none ${state === "ready" ? "opacity-100" : "opacity-0"}`}
				/>
			)}
		</span>
	);
}

/** A site's own icon beside its name; a globe until it is known, or where it won't load. */
export function SiteIcon({ src }: { src: string | undefined }) {
	const [failed, setFailed] = useState<string>();
	return src && src !== failed ? (
		<img
			src={src}
			alt=""
			width={16}
			height={16}
			referrerPolicy="no-referrer"
			className="size-4 shrink-0 object-contain"
			onError={() => setFailed(src)}
		/>
	) : (
		<GlobeIcon size={16} className="shrink-0 text-kumo-subtle" aria-hidden />
	);
}
