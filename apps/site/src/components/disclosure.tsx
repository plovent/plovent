import type { ReactNode } from "react";

/**
 * A quiet text button that shows or hides what follows it: "Show 15 more products".
 * The caller owns the state; `controls` names what it shows.
 */
export function DisclosureButton({
	open,
	controls,
	onToggle,
	children,
}: {
	open: boolean;
	controls: string;
	onToggle: () => void;
	children: ReactNode;
}) {
	return (
		<button
			type="button"
			aria-expanded={open}
			aria-controls={controls}
			onClick={onToggle}
			className="press inline-flex cursor-pointer items-center gap-2 rounded-corner border border-dashed border-line-strong bg-transparent px-3 py-2 text-small text-ink hover:border-solid hover:text-strong"
		>
			<span
				aria-hidden="true"
				className={open ? "rotate-90 transition-transform" : "transition-transform"}
			>
				›
			</span>
			{children}
		</button>
	);
}
