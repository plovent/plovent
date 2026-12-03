import type { ComponentProps, ReactNode } from "react";

import { cx, Row } from "@plovent/ui";
import { GlassLayer } from "./glass-layer.tsx";

const SIZES = {
	regular: "min-h-12 px-6 text-cta",
	small: "min-h-9 px-4 text-small",
} as const;

const VARIANTS = {
	primary:
		"rounded-corner bg-action text-action-ink shadow-action hover:bg-action-hover hover:text-action-hover-ink hover:shadow-action-hover",
	glass: "relative isolate rounded-corner text-hero-ink frost-ghost hover:frost-ghost-hover",
	/** The glass pill's look without the glass: its tint and a hairline, for the nav's bar. */
	ghost:
		"rounded-corner text-hero-ink frost-ghost bg-(--glass-frost-bg) shadow-[inset_0_0_0_1px_var(--line-strong)] hover:frost-ghost-hover",
	/** Cloudflare's own button's look, for the one action that goes to Cloudflare. */
	cloudflare:
		"rounded-corner border-2 border-cloudflare-button-rim bg-cloudflare-button text-cloudflare-button-ink hover:bg-cloudflare-button-hover",
} as const;

/** The glass each size refracts with: deeper on the bigger button. */
const GLASS = {
	regular: { depth: 10, dome: 8, strength: 20, blur: 5 },
	small: { depth: 8, dome: 6, strength: 18, blur: 5 },
} as const;

type ButtonProps = Omit<ComponentProps<"a">, "className" | "style"> & {
	variant: keyof typeof VARIANTS;
	size?: keyof typeof SIZES;
	/** Its click sends an event of its own, so autocapture leaves the click to it. */
	ownEvent?: boolean;
};

/**
 * A link that looks like a button: the orange pill, or a pill of liquid glass.
 * Press feedback and eased colours come with it; hover is for real pointers only.
 */
export function Button({ variant, size = "regular", ownEvent, children, ...props }: ButtonProps) {
	return (
		<a
			data-plovent-no-autocapture={ownEvent || undefined}
			className={cx(
				"press inline-flex cursor-pointer items-center gap-2 font-sans font-medium leading-none no-underline",
				SIZES[size],
				VARIANTS[variant],
			)}
			{...props}
		>
			{variant === "glass" && <GlassLayer {...GLASS[size]} />}
			{children}
		</a>
	);
}

export type ButtonAction = Omit<ButtonProps, "children" | "size"> & {
	label: string;
	/** Drawn before the label. */
	icon?: ReactNode;
};

/**
 * A row of actions, drawn from data rather than assembled by hand, so every
 * button in it is the same size and spaced alike.
 */
export function ButtonList({
	actions,
	size,
	enter,
}: {
	actions: readonly ButtonAction[];
	size?: ButtonProps["size"];
	/** Arrives on first view after this many ms (the `enter` utility). */
	enter?: number;
}) {
	return (
		<Row flexWrap gap="m" enter={enter}>
			{actions.map(({ label, icon, ...action }) => (
				<Button key={label} size={size} {...action}>
					{icon}
					{label}
				</Button>
			))}
		</Row>
	);
}
