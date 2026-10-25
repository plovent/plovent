import { type CSSProperties, type MouseEvent, type ReactNode, useEffect, useState } from "react";

/** Kumo picks light or dark from `data-mode`, not the OS, so follow the page's theme into it. */
const useMode = () => {
	const [dark, setDark] = useState(false);
	useEffect(() => {
		const root = document.documentElement;
		const system = matchMedia("(prefers-color-scheme: dark)");
		const read = () =>
			setDark(root.dataset.theme === "dark" || (root.dataset.theme !== "light" && system.matches));
		read();
		system.addEventListener("change", read);
		const observer = new MutationObserver(read);
		observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
		return () => {
			system.removeEventListener("change", read);
			observer.disconnect();
		};
	}, []);
	return dark ? "dark" : "light";
};

/**
 * A dashboard drawn in Kumo, the component library Cloudflare's own dashboard
 * uses: its canvas, light or dark with the page.
 */
export function DashboardShell({ children }: { children: ReactNode }) {
	return (
		<div
			className="flex min-w-0 flex-col overflow-hidden rounded-xl bg-kumo-canvas text-start font-sans text-base leading-normal text-kumo-default shadow-demo"
			data-mode={useMode()}
		>
			{children}
		</div>
	);
}

/** The bar across the top: the project, then its controls. */
export function DashboardBar({ children }: { children: ReactNode }) {
	return (
		<div className="flex flex-wrap items-center gap-x-4 gap-y-2.5 border-b border-kumo-hairline bg-kumo-base px-4 py-2.5">
			{children}
		</div>
	);
}

/** The project's name after a drop of the accent, with a badge beside it. */
export function DashboardProject({ name, badge }: { name: string; badge?: ReactNode }) {
	return (
		<div className="me-auto flex items-center gap-2 font-semibold text-kumo-strong">
			<span
				className="size-4 -rotate-45 rounded-full rounded-es-none bg-accent"
				aria-hidden="true"
			/>
			<span>{name}</span>
			{badge}
		</div>
	);
}

/**
 * When the next roll comes: a dot that fills as it nears, the countdown, and
 * how many events wait for it.
 */
export function RollStatus({
	progress,
	seconds,
	waiting,
}: {
	/** How far the roll has come, 0 to 1. */
	progress: number;
	seconds: number;
	waiting: number;
}) {
	return (
		<div
			className="inline-flex items-center gap-2 whitespace-nowrap rounded-full py-0.75 ps-1.5 pe-2.5 text-sm tabular-nums text-kumo-subtle ring-1 ring-kumo-hairline"
			style={{ "--roll": progress } as CSSProperties}
		>
			<span className="roll-dot" aria-hidden="true" />
			<span>
				Next roll in{" "}
				<b className="font-medium text-kumo-strong">0:{String(seconds).padStart(2, "0")}</b>
			</span>
			<span className="border-s border-kumo-hairline ps-2 max-sm:hidden">{waiting} waiting</span>
		</div>
	);
}

/** Below the bar: the nav rail beside the main grid, or above it when narrow. */
export function DashboardBody({ nav, children }: { nav: ReactNode; children: ReactNode }) {
	return (
		<div className="grid min-h-0 grid-cols-db max-md:grid-cols-1">
			{nav}
			{children}
		</div>
	);
}

const NAV_ITEM =
	"rounded-md px-2.5 py-1.5 text-kumo-default no-underline hover:bg-kumo-tint focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-kumo-brand data-current:bg-kumo-tint data-current:font-medium data-current:text-kumo-strong max-md:whitespace-nowrap";

/** The nav rail, `current` marked. Every item links to `href`. */
export function DashboardNav({
	label,
	items,
	current,
	href,
	onSelect,
}: {
	label: string;
	items: readonly string[];
	current: string;
	href: string;
	onSelect?: (item: string, event: MouseEvent<HTMLAnchorElement>) => void;
}) {
	return (
		<nav
			className="flex flex-col gap-px border-e border-kumo-hairline bg-kumo-base px-2 py-3 max-md:flex-row max-md:overflow-x-auto max-md:border-e-0 max-md:border-b"
			aria-label={label}
		>
			{items.map((item) => (
				<a
					key={item}
					href={href}
					className={NAV_ITEM}
					aria-current={item === current ? "page" : undefined}
					data-current={item === current || undefined}
					data-plovent-no-autocapture={onSelect !== undefined || undefined}
					onClick={(event) => onSelect?.(item, event)}
				>
					{item}
				</a>
			))}
		</nav>
	);
}

/** The main grid: five columns, or one when narrow. */
export function DashboardMain({ children }: { children: ReactNode }) {
	return (
		<div className="grid min-w-0 grid-cols-5 gap-3 p-4 max-md:grid-cols-1 max-md:p-3">
			{children}
		</div>
	);
}

/** A row of KPIs across the main grid. */
export function KpiRow({ children }: { children: ReactNode }) {
	return <div className="col-span-full grid grid-cols-3 gap-3 max-sm:grid-cols-1">{children}</div>;
}

/** Holds a dashboard's place at its height until its code arrives, so nothing below it moves. */
export function DashboardPlaceholder() {
	return <div className="h-160 rounded-xl ring-1 ring-line" />;
}
