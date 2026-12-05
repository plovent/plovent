/**
 * The hero's sky, handed to the visitor: a pane of dials over the live weather
 * (lib/weather-scene.ts) for the hour, the clouds, the rain and the wind, and
 * switches for snow and thunder. It starts on the sky that is really there,
 * and Reset gives that back. The hour moves the real sun: its path is today's,
 * where the scene takes the visitor to be. Each change that rests is an event,
 * as every other control's on the page is. Nothing is drawn until the scene
 * is, so a browser that keeps the poster is offered no dials for it. Beside
 * the headline where there is room; under the actions on a phone, closed to
 * its one line until asked for.
 */

import {
	type CSSProperties,
	type ReactNode,
	useEffect,
	useId,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";

import { live } from "../lib/live/live.ts";
import {
	clock,
	elevationAt,
	observedSky,
	rainWord,
	type Sky,
	type SkyControl,
	skyOverride,
	type SunPath as Sun,
	WIND_MAX,
} from "../lib/sky.ts";
import { noHeroSky, readHeroSky, setSky, subscribeHeroSky } from "../lib/weather-scene.ts";
import { GlassLayer } from "./glass-layer.tsx";
import { Label } from "./label.tsx";

/** How long a dial rests before its change is recorded, so a drag records once. */
const SETTLE_MS = 600;
/** The clock's steps, in minutes. */
const STEP = 10;

/**
 * The sun's path over the day, drawn 240 wide and 64 high: the horizon across the
 * middle, straight up at the top edge and straight down at the foot.
 */
const PATH = { width: 240, height: 64, horizon: 32, reach: 28 };
const pathX = (hour: number) => (hour / 24) * PATH.width;
const pathY = (elevation: number) => PATH.horizon - (elevation / 90) * PATH.reach;
const curve = (sun: Sun) =>
	sun.elevations
		.map(
			(elevation, i) =>
				`${i === 0 ? "M" : "L"}${pathX(i / 2).toFixed(1)} ${pathY(elevation).toFixed(1)}`,
		)
		.join("");

interface Mine {
	sky: Sky;
	touched: ReadonlySet<SkyControl>;
}

export function SkyControls(): ReactNode {
	const scene = useSyncExternalStore(subscribeHeroSky, readHeroSky, noHeroSky);
	// The visitor's own hour, read once: the dial's place until they move it.
	const [hour] = useState(() => {
		const now = new Date();
		return now.getHours() + now.getMinutes() / 60;
	});
	const [mine, setMine] = useState<Mine | null>(null);
	// On a phone the dials wait behind the pane's one line.
	const [open, setOpen] = useState(false);
	const body = useId();
	const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
	// Events show over the pane, not over the dial that made them: a tip there would cover the next dial.
	const pane = useRef<HTMLElement>(null);
	// The sky is the page's, the logo's too: leaving gives the observed one back.
	useEffect(
		() => () => {
			clearTimeout(settle.current);
			setSky(null);
		},
		[],
	);
	const { sun } = scene;
	if (!scene.ready || !sun) return null;

	const sky = mine?.sky ?? observedSky(scene.observed, hour);
	const record = (control: SkyControl, value: string | number | boolean) => {
		clearTimeout(settle.current);
		settle.current = setTimeout(
			() => live.capture("sky_changed", { control, value }, pane.current),
			typeof value === "boolean" ? 0 : SETTLE_MS,
		);
	};
	const change = <K extends SkyControl>(
		control: K,
		value: Sky[K],
		said: string | number | boolean,
	) => {
		const next = { ...sky, [control]: value };
		const touched = new Set(mine?.touched).add(control);
		// Snow needs something falling, and thunder a cloud to come from.
		if (control === "snow" && value === true && next.rain === 0) next.rain = 0.45;
		if (control === "thunder" && value === true && next.clouds < 0.85) {
			next.clouds = 0.85;
			touched.add("clouds");
		}
		setMine({ sky: next, touched });
		setSky(skyOverride(next, touched, sun.midnight));
		record(control, said);
	};
	const reset = () => {
		clearTimeout(settle.current);
		setMine(null);
		setSky(null);
		live.capture("sky_reset", {}, pane.current);
	};

	return (
		<aside ref={pane} className="sky-panel frost-glass" aria-label="Sky controls">
			<GlassLayer blur={16} />
			<div className="flex min-h-5 items-center gap-3">
				<Label as="span" size="micro" dot={mine !== null}>
					{mine ? "Your sky" : "Local sky"}
				</Label>
				<span className="ms-auto flex min-w-0 items-center gap-3">
					{mine ? (
						<button
							type="button"
							className="press -m-1 inline-flex cursor-pointer items-center gap-1.5 rounded-corner p-1 font-mono text-micro font-medium uppercase leading-label tracking-label text-muted hover:text-strong max-split:-m-3 max-split:p-3"
							data-plovent-no-autocapture
							onClick={reset}
						>
							<svg className="size-3 flex-none" viewBox="0 0 12 12" aria-hidden="true">
								<path
									d="M2.2 6a3.8 3.8 0 1 0 1.2-2.8M2 1.6v2h2"
									fill="none"
									stroke="currentColor"
									strokeWidth="1.4"
									strokeLinecap="round"
									strokeLinejoin="round"
								/>
							</svg>
							Reset
						</button>
					) : (
						scene.label && <span className="truncate text-micro text-muted">{scene.label}</span>
					)}
					<button
						type="button"
						className="press -m-3 inline-flex cursor-pointer items-center gap-1.5 rounded-corner p-3 font-mono text-micro font-medium uppercase leading-label tracking-label text-accent-ink split:hidden"
						aria-expanded={open}
						aria-controls={body}
						data-plovent-no-autocapture
						onClick={() => setOpen((was) => !was)}
					>
						{open ? "Close" : "Change"}
						<svg
							className="size-3 flex-none transition-transform duration-200 ease-gentle in-aria-expanded:rotate-180"
							viewBox="0 0 12 12"
							aria-hidden="true"
						>
							<path
								d="M2.5 4.5 6 8l3.5-3.5"
								fill="none"
								stroke="currentColor"
								strokeWidth="1.4"
								strokeLinecap="round"
								strokeLinejoin="round"
							/>
						</svg>
					</button>
				</span>
			</div>
			<div id={body} className="sky-body" data-open={open || undefined}>
				<SunPath
					sun={sun}
					hour={sky.hour}
					onChange={(value) => change("hour", value, clock(value))}
				/>
				<div className="grid gap-1">
					<Dial
						label="Clouds"
						value={sky.clouds}
						max={1}
						step={0.01}
						said={`${Math.round(sky.clouds * 100)}%`}
						onChange={(value) => change("clouds", value, Math.round(value * 100))}
					/>
					<Dial
						label="Rain"
						value={sky.rain}
						max={1}
						step={0.01}
						said={sky.snow && sky.rain > 0 ? "Snow" : rainWord(sky.rain)}
						onChange={(value) => change("rain", value, rainWord(value))}
					/>
					<Dial
						label="Wind"
						value={sky.wind}
						max={WIND_MAX}
						step={0.5}
						said={`${Math.round(sky.wind)} m/s`}
						onChange={(value) => change("wind", value, Math.round(value))}
					/>
				</div>
				<div className="flex gap-2">
					<Switch label="Snow" on={sky.snow} onChange={(on) => change("snow", on, on)}>
						<path d="M6 1v10M1.7 3.5l8.6 5M10.3 3.5l-8.6 5" />
					</Switch>
					<Switch label="Thunder" on={sky.thunder} onChange={(on) => change("thunder", on, on)}>
						<path d="M6.8 1 2.6 6.8h3L5 11l4.4-6H6.2z" />
					</Switch>
				</div>
			</div>
		</aside>
	);
}

/**
 * The hour, as the sun's place on today's path: above the horizon by day, a
 * moon under it by night. A range input lies over the drawing, unseen, so a
 * drag, a tap and the arrow keys all set it, and a screen reader hears a time.
 */
function SunPath({
	sun,
	hour,
	onChange,
}: {
	sun: Sun;
	hour: number;
	onChange: (hour: number) => void;
}) {
	const clip = useId();
	const elevation = elevationAt(sun, hour);
	const day = elevation > 0;
	const path = curve(sun);
	return (
		<div className="grid gap-1">
			<div className="flex items-baseline justify-between gap-3">
				<span className="font-mono text-micro font-medium uppercase leading-label tracking-label text-muted">
					Time
				</span>
				<span className="text-small leading-label tabular-nums text-strong">{clock(hour)}</span>
			</div>
			<div className="sky-path">
				<svg viewBox={`0 0 ${PATH.width} ${PATH.height}`} aria-hidden="true">
					<clipPath id={clip}>
						<rect width={PATH.width} height={PATH.horizon} />
					</clipPath>
					<path
						d={path}
						fill="none"
						className="stroke-line-strong"
						strokeDasharray="1 4"
						strokeLinecap="round"
					/>
					<path
						d={path}
						fill="none"
						className="stroke-accent"
						strokeWidth="1.5"
						clipPath={`url(#${clip})`}
					/>
					<path d={`M0 ${PATH.horizon}H${PATH.width}`} className="stroke-line-strong" />
					<g transform={`translate(${pathX(hour).toFixed(2)} ${pathY(elevation).toFixed(2)})`}>
						<circle r="10" fill="none" className="stroke-accent" data-ring />
						{day ? (
							<>
								<circle r="9" className="fill-accent-wash" />
								<circle r="5" className="fill-accent" />
							</>
						) : (
							<path d="M0 -5.5A5.5 5.5 0 1 0 5.5 0A4.4 4.4 0 0 1 0 -5.5Z" className="fill-strong" />
						)}
					</g>
				</svg>
				<input
					type="range"
					aria-label="Time of day"
					aria-valuetext={clock(hour)}
					min={0}
					max={24 * 60}
					step={STEP}
					value={Math.round((hour * 60) / STEP) * STEP}
					data-plovent-no-autocapture
					onChange={(event) => onChange(Number(event.currentTarget.value) / 60)}
				/>
			</div>
		</div>
	);
}

/** One dial: its name, the page's own slider, and what it is set to, said in words. */
function Dial({
	label,
	value,
	max,
	step,
	said,
	onChange,
}: {
	label: string;
	value: number;
	max: number;
	step: number;
	said: string;
	onChange: (value: number) => void;
}) {
	return (
		<div className="sky-row">
			<span className="font-mono text-micro font-medium uppercase leading-label tracking-label text-muted">
				{label}
			</span>
			<input
				type="range"
				className="range"
				data-compact
				aria-label={label}
				aria-valuetext={said}
				min={0}
				max={max}
				step={step}
				value={value}
				data-plovent-no-autocapture
				onChange={(event) => onChange(Number(event.currentTarget.value))}
				style={{ "--fill": max > 0 ? value / max : 0 } as CSSProperties}
			/>
			<span className="text-end text-small leading-label tabular-nums text-ink">{said}</span>
		</div>
	);
}

/** A switch for a kind of weather: a toggle button, pressed while it is on. Its children draw its glyph, 12 by 12. */
function Switch({
	label,
	on,
	onChange,
	children,
}: {
	label: string;
	on: boolean;
	onChange: (on: boolean) => void;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			aria-pressed={on}
			className="press inline-flex flex-1 cursor-pointer items-center justify-center gap-1.5 rounded-corner border border-dashed border-line-strong px-3 py-1.5 text-small leading-label text-muted hover:text-ink max-split:py-3 aria-pressed:border-solid aria-pressed:border-accent aria-pressed:bg-accent-wash aria-pressed:text-strong"
			data-plovent-no-autocapture
			onClick={() => onChange(!on)}
		>
			<svg
				className="size-3 flex-none"
				fill="none"
				stroke="currentColor"
				viewBox="0 0 12 12"
				strokeWidth="1.3"
				strokeLinecap="round"
				strokeLinejoin="round"
				aria-hidden="true"
			>
				{children}
			</svg>
			{label}
		</button>
	);
}
