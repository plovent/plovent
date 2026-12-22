/**
 * A form's blocks and its button, drawn as the form will show them on the
 * Forms page's builder: none of it live.
 */

import { CaretDownIcon } from "@phosphor-icons/react";
import { cx } from "@plovent/ui";
import type { ReactNode } from "react";

const BOX = "rounded-md border border-kumo-line bg-kumo-tint text-sm text-kumo-subtle";

/** What a block looks like on the form, none of it live. */
export function BlockPicture({
	look,
	label,
	required,
	placeholder,
	help,
	choices,
}: {
	look: "heading" | "words" | "line" | "area" | "select" | "radio" | "ticks" | "tick";
	label: string;
	required: boolean;
	placeholder: string;
	help: string;
	choices: readonly string[];
}) {
	if (look === "heading")
		return <span className="block text-lg font-semibold wrap-anywhere">{label}</span>;
	if (look === "words")
		return <span className="block text-sm whitespace-pre-wrap wrap-anywhere">{label}</span>;
	const mark = (round: boolean) => (
		<span
			className={cx(
				"size-4 shrink-0 border border-kumo-line bg-kumo-tint",
				round ? "rounded-full" : "rounded",
			)}
		/>
	);
	const title = (
		<span className="text-sm font-medium wrap-anywhere">
			{label}
			{required && <span className="text-kumo-danger"> *</span>}
		</span>
	);
	return (
		<span className="flex flex-col gap-1.5">
			{look === "tick" ? (
				<span className="flex items-center gap-2">
					{mark(false)}
					{title}
				</span>
			) : (
				title
			)}
			{look === "line" && (
				<span className={cx(BOX, "flex h-9 items-center truncate px-3")}>{placeholder}</span>
			)}
			{look === "area" && (
				<span className={cx(BOX, "block h-20 overflow-hidden px-3 py-2")}>{placeholder}</span>
			)}
			{look === "select" && (
				<span className={cx(BOX, "flex h-9 items-center justify-between px-3")}>
					Choose one
					<CaretDownIcon size={14} aria-hidden />
				</span>
			)}
			{(look === "radio" || look === "ticks") &&
				choices.map((choice) => (
					<span key={choice} className="flex items-center gap-2 text-sm wrap-anywhere">
						{mark(look === "radio")}
						{choice}
					</span>
				))}
			{help && <span className="text-xs text-kumo-subtle wrap-anywhere">{help}</span>}
		</span>
	);
}

/** The form's own button, as it is drawn. */
export function ButtonPicture({ children }: { children: ReactNode }) {
	return (
		<span className="inline-flex h-9 items-center rounded-md bg-kumo-brand px-4 text-sm font-medium text-white">
			{children}
		</span>
	);
}
