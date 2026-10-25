import type { ReactNode } from "react";

/**
 * Questions and their answers, each a native `<details>`: found by the
 * browser's find in page, readable by search engines, and opened by keyboard
 * with nothing added. Opening one eases its answer's height in where the
 * browser can interpolate to `auto`, and just shows it where it can't.
 */
export function FaqList({
	items,
	onOpen,
}: {
	items: ReadonlyArray<{ q: string; a: ReactNode }>;
	/** A question opened, by its index. */
	onOpen?: (index: number, summary: HTMLElement) => void;
}) {
	return (
		<div className="border-t border-dashed border-line-strong">
			{items.map(({ q, a }, index) => (
				<details
					key={q}
					className="faq border-b border-dashed border-line-strong"
					onToggle={(event) => {
						const details = event.currentTarget;
						const summary = details.querySelector("summary");
						if (details.open && summary) onOpen?.(index, summary);
					}}
				>
					<summary
						data-plovent-no-autocapture={onOpen !== undefined || undefined}
						className="faq-summary flex cursor-pointer list-none items-start justify-between gap-6 py-5 font-display text-cta font-medium leading-note tracking-head text-strong"
					>
						{q}
						<span className="faq-mark" aria-hidden="true" />
					</summary>
					<div className="max-w-measure pb-6 text-body text-pretty text-muted">{a}</div>
				</details>
			))}
		</div>
	);
}
