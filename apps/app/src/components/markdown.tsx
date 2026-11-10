/**
 * Markdown as a dashboard's text tile is written (API.md §5.28): headings,
 * lists, quotes, fenced code and paragraphs, their lines kept; bold,
 * italics, code and links within a line. Built as React elements, never as
 * HTML, so whatever a note says is shown as words: a tag in it is text, and
 * a link goes only to a web or mail address.
 */

import type { ReactNode } from "react";

type Block =
	| { kind: "heading"; level: number; text: string }
	| { kind: "list"; ordered: boolean; items: string[] }
	| { kind: "quote"; lines: string[] }
	| { kind: "code"; text: string }
	| { kind: "paragraph"; lines: string[] };

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const BULLET = /^\s*[-*+]\s+(.*)$/;
const NUMBERED = /^\s*\d{1,9}[.)]\s+(.*)$/;
const QUOTE = /^\s*>\s?(.*)$/;
const FENCE = /^\s*(```|~~~)/;

/** The note's blocks, line by line. */
export function blocksOf(text: string): Block[] {
	const blocks: Block[] = [];
	const lines = text.replace(/\r\n?/g, "\n").split("\n");
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i] as string;
		const last = blocks.at(-1);
		const fence = FENCE.exec(line);
		if (fence) {
			const code: string[] = [];
			for (
				i++;
				i < lines.length && !(lines[i] as string).trim().startsWith(fence[1] as string);
				i++
			)
				code.push(lines[i] as string);
			blocks.push({ kind: "code", text: code.join("\n") });
			continue;
		}
		if (line.trim() === "") {
			blocks.push({ kind: "paragraph", lines: [] });
			continue;
		}
		const heading = HEADING.exec(line);
		if (heading) {
			blocks.push({
				kind: "heading",
				level: (heading[1] as string).length,
				text: heading[2] as string,
			});
			continue;
		}
		const bullet = BULLET.exec(line);
		const numbered = bullet ? null : NUMBERED.exec(line);
		if (bullet || numbered) {
			const ordered = numbered !== null;
			const item = ((bullet ?? numbered) as RegExpExecArray)[1] as string;
			if (last?.kind === "list" && last.ordered === ordered) last.items.push(item);
			else blocks.push({ kind: "list", ordered, items: [item] });
			continue;
		}
		const quote = QUOTE.exec(line);
		if (quote) {
			if (last?.kind === "quote") last.lines.push(quote[1] as string);
			else blocks.push({ kind: "quote", lines: [quote[1] as string] });
			continue;
		}
		if (last?.kind === "paragraph" && last.lines.length) last.lines.push(line);
		else blocks.push({ kind: "paragraph", lines: [line] });
	}
	return blocks.filter((block) => block.kind !== "paragraph" || block.lines.length > 0);
}

const INLINE =
	/`([^`]+)`|\*\*(.+?)\*\*|__(.+?)__|\*([^*\s](?:[^*]*[^*\s])?)\*|(?<![\w])_([^_\s](?:[^_]*[^_\s])?)_(?![\w])|\[([^\]]+)\]\(([^)\s]+)\)/g;

/** Where a link may go: a web or mail address, nothing a browser would run. */
export const safeHref = (href: string) => (/^(https?:\/\/|mailto:)/i.test(href) ? href : null);

/** A line's words, with their bold, italics, code and links. */
function inline(text: string, key = ""): ReactNode[] {
	const nodes: ReactNode[] = [];
	let at = 0;
	for (const match of text.matchAll(INLINE)) {
		const start = match.index ?? 0;
		if (start > at) nodes.push(text.slice(at, start));
		const k = `${key}${start}`;
		const [, code, strong, strong2, em, em2, label, href] = match;
		if (code !== undefined)
			nodes.push(
				<code key={k} className="rounded bg-kumo-tint px-1 font-mono text-xs">
					{code}
				</code>,
			);
		else if (strong !== undefined || strong2 !== undefined)
			nodes.push(<strong key={k}>{inline((strong ?? strong2) as string, `${k}.`)}</strong>);
		else if (em !== undefined || em2 !== undefined)
			nodes.push(<em key={k}>{inline((em ?? em2) as string, `${k}.`)}</em>);
		else if (label !== undefined) {
			const safe = safeHref(href as string);
			nodes.push(
				safe ? (
					<a
						key={k}
						href={safe}
						target="_blank"
						rel="noopener noreferrer"
						className="text-kumo-link underline"
					>
						{inline(label, `${k}.`)}
					</a>
				) : (
					<span key={k}>{inline(label, `${k}.`)}</span>
				),
			);
		}
		at = start + match[0].length;
	}
	if (at < text.length) nodes.push(text.slice(at));
	return nodes;
}

/** Lines one after another, each its own. */
const linesOf = (lines: readonly string[], key: string) =>
	lines.flatMap((line, i) => [
		// A line break is its place among the lines.
		// oxlint-disable-next-line react/no-array-index-key
		...(i > 0 ? [<br key={`${key}br${i}`} />] : []),
		...inline(line, `${key}l${i}.`),
	]);

const HEADINGS = ["text-lg font-semibold", "text-base font-semibold", "text-sm font-semibold"];

export function Markdown({ text }: { text: string }) {
	return (
		<div className="flex flex-col gap-2 text-sm break-words text-kumo-default">
			{blocksOf(text).map((block, i) => {
				const key = String(i);
				switch (block.kind) {
					case "heading": {
						// Under the page's own heading: a note's first level is the page's third.
						const Tag = `h${Math.min(block.level + 1, 6)}` as "h2";
						return (
							<Tag key={key} className={HEADINGS[Math.min(block.level, 3) - 1]}>
								{inline(block.text, `${key}.`)}
							</Tag>
						);
					}
					case "list": {
						const List = block.ordered ? "ol" : "ul";
						return (
							<List
								key={key}
								className={`flex flex-col gap-1 ps-5 ${block.ordered ? "list-decimal" : "list-disc"}`}
							>
								{block.items.map((item, at) => (
									// An item is its place in the list.
									// oxlint-disable-next-line react/no-array-index-key
									<li key={at}>{inline(item, `${key}.${at}.`)}</li>
								))}
							</List>
						);
					}
					case "quote":
						return (
							<blockquote key={key} className="border-s-2 border-kumo-line ps-3 text-kumo-subtle">
								{linesOf(block.lines, key)}
							</blockquote>
						);
					case "code":
						return (
							<pre
								key={key}
								className="overflow-x-auto rounded-md bg-kumo-tint p-2 font-mono text-xs"
							>
								{block.text}
							</pre>
						);
					default:
						return (
							<p key={key} className="text-pretty">
								{linesOf(block.lines, key)}
							</p>
						);
				}
			})}
		</div>
	);
}
