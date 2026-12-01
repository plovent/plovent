import type { IconNode } from "lucide";
import { MorphIcon } from "morphicons/react";
import { Component, type KeyboardEvent, type ReactNode, Suspense, useRef, useState } from "react";

import { cx } from "@plovent/ui";
import { reportError } from "../lib/report.ts";
import { Frame } from "./frame.tsx";

/**
 * The landing tour's tabs, as WAI-ARIA's tabs pattern has them: one tab in
 * the page's tab order, arrows move and choose, Home and End jump. A tab
 * pointed at or focused calls `onWarm`, so its panel's code can come early.
 * Each tab's glyph morphs to its second face while it is chosen or a mouse is
 * over it; morphicons honours reduced motion with `reducedMotion="user"`.
 */
export function TourTabs({
	label,
	tabs,
	chosen,
	onChoose,
	onWarm,
}: {
	label: string;
	tabs: ReadonlyArray<{ id: string; tab: string; icon: { rest: IconNode; hover: IconNode } }>;
	chosen: number;
	onChoose: (index: number, tab: HTMLButtonElement | null) => void;
	onWarm: (index: number) => void;
}) {
	const refs = useRef<Array<HTMLButtonElement | null>>([]);
	const [pointed, setPointed] = useState<number | null>(null);
	const move = (index: number) => {
		refs.current[index]?.focus();
		onChoose(index, refs.current[index] ?? null);
	};
	const onKey = (event: KeyboardEvent) => {
		const last = tabs.length - 1;
		const next =
			event.key === "ArrowRight"
				? chosen === last
					? 0
					: chosen + 1
				: event.key === "ArrowLeft"
					? chosen === 0
						? last
						: chosen - 1
					: event.key === "Home"
						? 0
						: event.key === "End"
							? last
							: null;
		if (next === null) return;
		event.preventDefault();
		move(next);
	};
	return (
		<div
			role="tablist"
			aria-label={label}
			tabIndex={-1}
			className="tour-tabs mb-6 flex gap-1 overflow-x-auto"
			onKeyDown={onKey}
		>
			{tabs.map((each, index) => (
				<button
					key={each.id}
					ref={(el) => {
						refs.current[index] = el;
					}}
					type="button"
					role="tab"
					id={`tour-tab-${each.id}`}
					aria-selected={index === chosen}
					aria-controls="tour-panel"
					tabIndex={index === chosen ? 0 : -1}
					onClick={(event) => onChoose(index, event.currentTarget)}
					onPointerEnter={(event) => {
						onWarm(index);
						if (event.pointerType === "mouse") setPointed(index);
					}}
					onPointerLeave={() => setPointed(null)}
					onFocus={() => onWarm(index)}
					className={cx(
						"press inline-flex shrink-0 cursor-pointer items-center gap-2 whitespace-nowrap rounded-corner border px-3 py-2 text-small transition-colors duration-200 ease-gentle",
						index === chosen
							? "border-line-strong bg-raised text-strong shadow-hairline"
							: "border-transparent text-muted hover:text-ink",
					)}
				>
					<span
						aria-hidden="true"
						className={cx(
							"flex size-4 items-center transition-colors duration-200 ease-gentle",
							index === chosen ? "text-accent-ink" : "text-muted",
						)}
					>
						<MorphIcon
							icon={index === chosen || index === pointed ? each.icon.hover : each.icon.rest}
							size={16}
							strokeWidth={1.75}
							spring="snappy"
							reducedMotion="user"
						/>
					</span>
					{each.tab}
				</button>
			))}
		</div>
	);
}

/**
 * The chosen tab's panel: its claim and line, then its working miniature in
 * the blueprint frame, at a height held while its code loads.
 */
export function TourPanel({
	id,
	title,
	line,
	children,
}: {
	id: string;
	title: string;
	line: string;
	/** The miniature, or nothing until the tour nears the screen. */
	children: ReactNode;
}) {
	return (
		<div role="tabpanel" id="tour-panel" aria-labelledby={`tour-tab-${id}`} className="grid gap-6">
			<div className="grid gap-2">
				<h3 className="m-0 font-display text-cta font-medium leading-note tracking-head text-strong">
					{title}
				</h3>
				<p className="m-0 max-w-measure text-body text-pretty text-muted">{line}</p>
			</div>
			<Frame>
				<div className="min-h-tour">
					<PanelBoundary key={id}>
						<Suspense fallback={null}>{children}</Suspense>
					</PanelBoundary>
				</div>
			</Frame>
		</div>
	);
}

/** A panel that fails to load or draw leaves its space empty and the tour working. */
class PanelBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
	override state = { failed: false };
	static getDerivedStateFromError() {
		return { failed: true };
	}
	override componentDidCatch(error: unknown) {
		reportError("[tour] a panel did not load", error);
	}
	override render() {
		return this.state.failed ? null : this.props.children;
	}
}
