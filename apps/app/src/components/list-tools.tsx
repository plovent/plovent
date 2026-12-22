/**
 * What a list that may grow has around it: a field that keeps it to what
 * holds the words typed, a long table cut to its first rows until more are
 * asked for, a value's copy button, and the header's skeleton a screen of
 * one thing shows while it's read. What's typed stays on the page, never in
 * the address: it may be a person's.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { CheckIcon, CopySimpleIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { type ReactNode, useEffect, useState } from "react";

import { formatCount } from "../lib/format.ts";
import { Card } from "./cards.tsx";
import { PageBody } from "./shell.tsx";
import { Placeholder } from "./states.tsx";

/** Whether every word typed is in one of the texts, any case: everything holds nothing typed. */
export function holds(typed: string, ...texts: ReadonlyArray<string | null | undefined>): boolean {
	const text = texts.filter(Boolean).join("\n").toLowerCase();
	return typed
		.toLowerCase()
		.split(/\s+/u)
		.every((word) => text.includes(word));
}

/** A list's search field, in its card's head. */
export function Find({
	label,
	placeholder = "Search",
	value,
	onChange,
}: {
	/** Said to a screen reader, as the field shows no label. */
	label: string;
	placeholder?: string;
	value: string;
	onChange: (value: string) => void;
}) {
	return (
		<Input
			aria-label={label}
			placeholder={placeholder}
			type="search"
			size="sm"
			className="w-48 max-w-full"
			maxLength={200}
			value={value}
			onChange={(event) => onChange(event.target.value)}
		/>
	);
}

/** What is typed, once it has stopped changing for a moment: a search asked once, not at each key. */
export function useSettled(value: string, wait = 250): string {
	const [settled, setSettled] = useState(value);
	useEffect(() => {
		if (value === settled) return;
		const timer = setTimeout(() => setSettled(value), value === "" ? 0 : wait);
		return () => clearTimeout(timer);
	}, [value, settled, wait]);
	return settled;
}

/** A long list's first rows, and a button for the rest, a few at a time. */
export function Capped<T>({
	rows,
	first = 10,
	children,
}: {
	rows: readonly T[];
	/** How many show at first. */
	first?: number;
	children: (shown: readonly T[]) => ReactNode;
}) {
	const [most, setMost] = useState(first);
	const left = rows.length - most;
	return (
		<Stack gap="s">
			{children(rows.slice(0, most))}
			{(left > 0 || most > first) && (
				<Row gap="s" alignItems="center" flexWrap>
					{left > 0 && (
						<Button size="sm" variant="secondary" onClick={() => setMost(most + first * 2)}>
							Show {formatCount(Math.min(left, first * 2))} more
						</Button>
					)}
					{most > first && (
						<Button size="sm" variant="ghost" onClick={() => setMost(first)}>
							Show fewer
						</Button>
					)}
					<Text variant="small" tone="muted">
						{formatCount(Math.min(most, rows.length))} of {formatCount(rows.length)}
					</Text>
				</Row>
			)}
		</Stack>
	);
}

/** Copies a value shown beside it, as a key or an id is, and says it did. */
export function CopyButton({ text, label }: { text: string; label: string }) {
	const [copied, setCopied] = useState(false);
	useEffect(() => {
		if (!copied) return;
		const timer = setTimeout(() => setCopied(false), 1500);
		return () => clearTimeout(timer);
	}, [copied]);
	return (
		<Button
			size="xs"
			variant="ghost"
			shape="square"
			aria-label={copied ? "Copied" : label}
			title={label}
			icon={copied ? <CheckIcon /> : <CopySimpleIcon />}
			onClick={() => {
				navigator.clipboard.writeText(text).then(
					() => setCopied(true),
					() => setCopied(false),
				);
			}}
		/>
	);
}

/** A screen of one thing while it's read: its cards' places held under its header. */
export function DetailPlaceholder() {
	return (
		<PageBody>
			<Card title="Loading" wide>
				<Placeholder height="chart" />
			</Card>
		</PageBody>
	);
}
