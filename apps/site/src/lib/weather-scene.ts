import type { OrbCommand, OrbReply, WeatherTarget } from "./orb-weather.ts";

// The mark, in each wordmark and the hero, and the hero's sky share one worker.
let worker: Worker | undefined;
let nextId = 0;
const listeners = new Map<number, (message: OrbReply) => void>();

/** Bound the hero's GPU work while keeping small logo canvases sharp. */
export function weatherDimensions(
	width: number,
	height: number,
	dpr: number,
	target: WeatherTarget,
) {
	const scale =
		target === "hero"
			? Math.min(dpr || 1, 1, 1280 / Math.max(width, height, 1))
			: Math.min(dpr || 1, 2);
	return {
		width: Math.max(1, Math.round(width * scale)),
		height: Math.max(1, Math.round(height * scale)),
	};
}

function getWorker() {
	if (worker) return worker;
	const current = new Worker(new URL("./orb-weather.worker.ts", import.meta.url), {
		type: "module",
	});
	current.addEventListener("message", (event: MessageEvent<OrbReply>) =>
		listeners.get(event.data.id)?.(event.data),
	);
	current.addEventListener("error", () => {
		if (worker !== current) return;
		current.terminate();
		worker = undefined;
		for (const [id, listener] of listeners) listener({ id, type: "error" });
		listeners.clear();
	});
	worker = current;
	return current;
}

/**
 * `?webgl=force` draws the live sky on a software rasterizer too, as orb3d's
 * `webgl: "force"` does. Without it, the worker keeps the poster there. It is
 * for automated screenshots and recordings: headless Chromium draws on
 * SwiftShader, which counts as software.
 */
function forcedWebGL() {
	return new URLSearchParams(location.search).get("webgl") === "force";
}

/** Upgrade the mark or the hero's sky to a worker canvas, and release it on React unmount. */
export function mountWeatherScene(
	root: HTMLElement,
	canvas: HTMLCanvasElement,
	target: WeatherTarget = "orb",
	/** Whether hovering the sky names the weather: not behind a form, where it covers the fields. */
	titled = true,
	/** Called with the local weather's label once it is known. */
	onWeather?: (label: string) => void,
) {
	const id = ++nextId;
	const now = new Date();
	if (titled) root.title = "Local sky";
	root.dataset.sky = now.getHours() >= 6 && now.getHours() < 18 ? "day" : "night";
	const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
	if (
		!canvas.transferControlToOffscreen ||
		typeof Worker === "undefined" ||
		typeof IntersectionObserver === "undefined" ||
		typeof ResizeObserver === "undefined" ||
		connection?.saveData
	) {
		return () => {};
	}

	let started = false;
	let failed = false;
	let visible = false;
	let skipped = false;
	let suspended = false;
	const motion = matchMedia("(prefers-reduced-motion: reduce)");
	// Under --breakpoint-split the hero's veil (packages/ui's hero-veil) covers all of its sky.
	const narrow = matchMedia("(width < 60rem)");
	const send = (command: OrbCommand) => {
		// Worker messages have no targetOrigin; this rule applies to Window messages.
		// oxlint-disable-next-line unicorn/require-post-message-target-origin
		if (started && !failed) worker?.postMessage(command);
	};
	const dimensions = () => {
		const { width, height } = root.getBoundingClientRect();
		return {
			...weatherDimensions(width, height, devicePixelRatio, target),
			veiled: target === "hero" && narrow.matches,
		};
	};
	const playback = () =>
		send({ id, type: "active", active: visible && !skipped && !suspended && !document.hidden });
	const poster = () => {
		delete root.dataset.orbReady;
		delete root.dataset.orbWeather;
	};
	const receive = (message: OrbReply) => {
		if (message.type === "ready") {
			root.dataset.orbReady = "true";
		} else if (message.type === "weather") {
			if (titled) root.title = `${message.label} · Weather by MET Norway`;
			onWeather?.(message.label);
			root.dataset.orbWeather = "live";
		} else {
			failed = true;
			poster();
		}
	};
	const start = () => {
		if (started || failed) return;
		try {
			const current = getWorker();
			listeners.set(id, receive);
			const offscreen = canvas.transferControlToOffscreen();
			current.postMessage(
				{
					id,
					type: "init",
					canvas: offscreen,
					target,
					...dimensions(),
					time: now.getTime(),
					offset: now.getTimezoneOffset(),
					reduced: motion.matches,
					force: forcedWebGL(),
				} satisfies OrbCommand,
				[offscreen],
			);
			started = true;
			playback();
		} catch {
			receive({ id, type: "error" });
		}
	};
	const approach = new IntersectionObserver(
		(entries) => {
			if (entries.some((entry) => entry.isIntersecting)) {
				approach.disconnect();
				start();
			}
		},
		{ rootMargin: "200px" },
	);
	const visibility = new IntersectionObserver((entries) => {
		visible = entries.some((entry) => entry.isIntersecting);
		playback();
	});
	const resize = new ResizeObserver(() => send({ id, type: "resize", ...dimensions() }));
	const contentVisibility = (event: Event) => {
		skipped = (event as Event & { skipped: boolean }).skipped;
		playback();
	};
	const changedMotion = () => send({ id, type: "motion", reduced: motion.matches });
	const pageHide = () => {
		suspended = true;
		playback();
	};
	const pageShow = () => {
		suspended = false;
		playback();
	};
	approach.observe(root);
	visibility.observe(root);
	resize.observe(root);
	root.addEventListener("contentvisibilityautostatechange", contentVisibility);
	document.addEventListener("visibilitychange", playback);
	motion.addEventListener("change", changedMotion);
	window.addEventListener("pagehide", pageHide);
	window.addEventListener("pageshow", pageShow);
	return () => {
		approach.disconnect();
		visibility.disconnect();
		resize.disconnect();
		root.removeEventListener("contentvisibilityautostatechange", contentVisibility);
		document.removeEventListener("visibilitychange", playback);
		motion.removeEventListener("change", changedMotion);
		window.removeEventListener("pagehide", pageHide);
		window.removeEventListener("pageshow", pageShow);
		// Dispose still runs after a scene failure, to free its GL objects.
		// oxlint-disable-next-line unicorn/require-post-message-target-origin
		if (started) worker?.postMessage({ id, type: "dispose" } satisfies OrbCommand);
		listeners.delete(id);
		if (listeners.size === 0) {
			worker?.terminate();
			worker = undefined;
		}
		poster();
	};
}
