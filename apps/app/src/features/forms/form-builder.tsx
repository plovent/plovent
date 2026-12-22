/**
 * A form built of blocks: each dragged in from the palette or pressed to add
 * it, moved by its handle, by dragging or the arrow keys, and pressed to be
 * changed where it stands. What moved is said to a screen reader; one
 * deleted can be put back.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Switch } from "@cloudflare/kumo/components/switch";
import {
	AtIcon,
	CalendarBlankIcon,
	CaretCircleDownIcon,
	CheckSquareIcon,
	CopyIcon,
	HashIcon,
	type Icon,
	LinkIcon,
	ListChecksIcon,
	ParagraphIcon,
	PhoneIcon,
	RadioButtonIcon,
	TextAlignLeftIcon,
	TextHIcon,
	TextTIcon,
	TrashIcon,
} from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useEffect, useRef, useState } from "react";

import { FieldWidth } from "../../components/bits.tsx";
import { Choice } from "../../components/choice.tsx";
import {
	BlockPicture,
	BuilderColumns,
	ButtonPicture,
	Canvas,
	CanvasBlock,
	Dragged,
	OpenBlock,
	OpensBlock,
	PaletteItem,
	UnderBlocks,
} from "../../components/form-canvas.tsx";
import { Announce } from "../../components/tile-grid.tsx";
import { type Held, useBlockDrag, useSlides } from "./drag.ts";
import {
	type Block,
	blockOf,
	BLOCKS,
	type BlockType,
	choicesOf,
	hasChoices,
	hasPlaceholder,
	isWords,
	mayRequire,
	moved,
	namesOf,
	nextKey,
	type Problems,
	putIn,
	TYPES,
} from "./form.ts";

const ICONS: Record<BlockType, Icon> = {
	text: TextTIcon,
	textarea: TextAlignLeftIcon,
	email: AtIcon,
	phone: PhoneIcon,
	url: LinkIcon,
	number: HashIcon,
	date: CalendarBlankIcon,
	select: CaretCircleDownIcon,
	radio: RadioButtonIcon,
	checkboxes: ListChecksIcon,
	checkbox: CheckSquareIcon,
	heading: TextHIcon,
	paragraph: ParagraphIcon,
};

const LOOKS = {
	text: "line",
	email: "line",
	phone: "line",
	url: "line",
	number: "line",
	date: "line",
	textarea: "area",
	select: "select",
	radio: "radio",
	checkboxes: "ticks",
	checkbox: "tick",
	heading: "heading",
	paragraph: "words",
} as const satisfies Record<BlockType, string>;

/** What a question can be turned into. */
const QUESTIONS = Object.fromEntries(
	TYPES.filter((type) => !isWords(type)).map((type) => [type, BLOCKS[type]]),
);

const titleOf = (block: Block) => block.label.trim() || BLOCKS[block.type];

export function FormBuilder({
	blocks,
	button,
	problems,
	onBlocks,
	onButton,
}: {
	blocks: readonly Block[];
	button: string;
	problems: Problems["blocks"];
	onBlocks: (change: (blocks: Block[]) => Block[]) => void;
	onButton: (button: string) => void;
}) {
	/** The block open to be changed, or the form's button. */
	const [open, setOpen] = useState<number | "button" | null>(null);
	const [said, setSaid] = useState("");
	const [gone, setGone] = useState<{ block: Block; at: number } | null>(null);
	/** The handle the focus goes back to: a block moved in the page loses it. */
	const focus = useRef<number | null>(null);

	const add = (type: BlockType, gap: number) => {
		const block = blockOf(nextKey(blocks), type);
		onBlocks((now) => putIn(now, block, gap));
		setOpen(block.key);
		setSaid(`${BLOCKS[type]} added, ${gap + 1} of ${blocks.length + 1}.`);
	};
	const move = (key: number, gap: number) => {
		const next = moved(blocks, key, gap);
		const at = next.findIndex((block) => block.key === key);
		const block = next[at];
		if (!block || blocks[at] === block) return;
		onBlocks((now) => moved(now, key, gap));
		setSaid(`${titleOf(block)} moved, ${at + 1} of ${next.length}.`);
		focus.current = key;
	};
	const drop = (held: Held, gap: number) =>
		"type" in held ? add(held.type, gap) : move(held.key, gap);
	const { canvas, label, drag, hold, wasDragged } = useBlockDrag(drop);
	useSlides(canvas, blocks.map((block) => block.key).join());
	useEffect(() => {
		if (focus.current === null) return;
		canvas.current?.querySelector<HTMLElement>(`[data-handle="${focus.current}"]`)?.focus();
		focus.current = null;
	});

	const held = drag?.held;
	const heldAt = held && "key" in held ? blocks.findIndex((block) => block.key === held.key) : -1;
	const gap = drag?.gap ?? null;
	// Beside where it already stands, letting go changes nothing: no line.
	const line = gap !== null && !(heldAt >= 0 && (gap === heldAt || gap === heldAt + 1));
	const heldBlock = blocks[heldAt];
	const names = namesOf(blocks);

	return (
		<Stack gap="s">
			<BuilderColumns
				palette={TYPES.map((type) => (
					<PaletteItem
						key={type}
						icon={ICONS[type]}
						label={BLOCKS[type]}
						onPointerDown={hold({ type })}
						onClick={() => {
							if (wasDragged()) return;
							// After the block open, where the person is; else last.
							const at = blocks.findIndex((block) => block.key === open);
							add(type, at < 0 ? blocks.length : at + 1);
						}}
					/>
				))}
			>
				<Canvas ref={canvas} empty={blocks.length === 0} over={gap !== null}>
					{blocks.map((block, at) => (
						<CanvasBlock
							key={block.key}
							id={block.key}
							name={titleOf(block)}
							selected={open === block.key}
							held={heldAt === at}
							line={
								!line
									? null
									: gap === at
										? "before"
										: gap === blocks.length && at === blocks.length - 1
											? "after"
											: null
							}
							wrong={problems.has(block.key)}
							onHold={hold({ key: block.key })}
							onMove={(by) => {
								const next = by < 0 ? at - 1 : at + 2;
								if (next >= 0 && next <= blocks.length) move(block.key, next);
							}}
						>
							{open === block.key ? (
								<BlockFields
									block={block}
									name={names[at] ?? ""}
									problem={problems.get(block.key)}
									onChange={(change) =>
										onBlocks((now) =>
											now.map((one) => (one.key === block.key ? { ...one, ...change } : one)),
										)
									}
									onCopy={() => {
										const copy = { ...block, key: nextKey(blocks), name: "" };
										onBlocks((now) => putIn(now, copy, at + 1));
										setOpen(copy.key);
										setSaid(`${titleOf(block)} copied.`);
									}}
									onDelete={() => {
										onBlocks((now) => now.filter((one) => one.key !== block.key));
										setGone({ block, at });
										setOpen(null);
									}}
									onDone={() => {
										setOpen(null);
										focus.current = block.key;
									}}
								/>
							) : (
								<OpensBlock label={`Edit ${titleOf(block)}`} onClick={() => setOpen(block.key)}>
									<BlockPicture
										look={LOOKS[block.type]}
										label={titleOf(block)}
										required={mayRequire(block.type) && block.required}
										placeholder={block.placeholder}
										help={block.help}
										choices={[...new Set(choicesOf(block))]}
									/>
								</OpensBlock>
							)}
						</CanvasBlock>
					))}
					<UnderBlocks>
						{open === "button" ? (
							<OpenBlock>
								<Row gap="s" alignItems="end">
									<Input
										label="Button"
										size="sm"
										maxLength={100}
										placeholder="Send"
										value={button}
										onChange={(event) => onButton(event.target.value)}
										onKeyDown={(event) => event.key === "Enter" && setOpen(null)}
									/>
									<Button size="sm" variant="secondary" onClick={() => setOpen(null)}>
										Done
									</Button>
								</Row>
							</OpenBlock>
						) : (
							<OpensBlock label="Edit the button" onClick={() => setOpen("button")}>
								<ButtonPicture>{button.trim() || "Send"}</ButtonPicture>
							</OpensBlock>
						)}
					</UnderBlocks>
				</Canvas>
			</BuilderColumns>
			{gone && (
				<Row gap="xs" alignItems="center">
					<Text variant="small" tone="muted">
						{titleOf(gone.block)} deleted.
					</Text>
					<Button
						size="sm"
						variant="ghost"
						onClick={() => {
							// Its key may be another's by now.
							const block = { ...gone.block, key: nextKey(blocks) };
							onBlocks((now) => putIn(now, block, gone.at));
							setGone(null);
							setSaid(`${titleOf(block)} put back.`);
						}}
					>
						Undo
					</Button>
				</Row>
			)}
			<Announce>{said}</Announce>
			<Dragged
				ref={label}
				label={heldBlock ? titleOf(heldBlock) : held && "type" in held ? BLOCKS[held.type] : null}
			/>
		</Stack>
	);
}

/** A block open where it stands. */
function BlockFields({
	block,
	name,
	problem,
	onChange,
	onCopy,
	onDelete,
	onDone,
}: {
	block: Block;
	/** The field it is kept as, typed or not. */
	name: string;
	problem: { at: "label" | "name" | "choices"; text: string } | undefined;
	onChange: (change: Partial<Block>) => void;
	onCopy: () => void;
	onDelete: () => void;
	onDone: () => void;
}) {
	const first = useRef<HTMLDivElement>(null);
	// Opened, its words are ready to be typed over.
	useEffect(() => {
		const field = first.current?.querySelector<HTMLInputElement | HTMLTextAreaElement>(
			"input, textarea",
		);
		field?.focus();
		field?.select();
	}, []);
	const wrong = (at: "label" | "name" | "choices") =>
		problem?.at === at ? problem.text : undefined;
	const words = isWords(block.type);
	const title = titleOf(block);
	return (
		<OpenBlock>
			<Stack ref={first} gap="s">
				{block.type === "paragraph" ? (
					<InputArea
						label="Text"
						size="sm"
						rows={3}
						maxLength={2000}
						value={block.label}
						onValueChange={(label) => onChange({ label })}
						error={wrong("label")}
					/>
				) : (
					<Input
						label={block.type === "heading" ? "Heading" : "Label"}
						size="sm"
						maxLength={500}
						value={block.label}
						onChange={(event) => onChange({ label: event.target.value })}
						onKeyDown={(event) => event.key === "Enter" && onDone()}
						error={wrong("label")}
					/>
				)}
				{hasChoices(block.type) && (
					<InputArea
						label="Choices, one per line"
						size="sm"
						rows={Math.min(10, Math.max(3, block.choices.split("\n").length + 1))}
						value={block.choices}
						onValueChange={(choices) => onChange({ choices })}
						error={wrong("choices")}
					/>
				)}
				{!words && (
					<>
						<Row gap="s" alignItems="start" flexWrap>
							{hasPlaceholder(block.type) && (
								<FieldWidth>
									<Input
										label="Placeholder"
										size="sm"
										maxLength={500}
										value={block.placeholder}
										onChange={(event) => onChange({ placeholder: event.target.value })}
									/>
								</FieldWidth>
							)}
							<FieldWidth>
								<Input
									label="Help text"
									size="sm"
									maxLength={500}
									value={block.help}
									onChange={(event) => onChange({ help: event.target.value })}
								/>
							</FieldWidth>
							<FieldWidth>
								<Input
									label="Saved as"
									description="Its name in submissions and exports."
									size="sm"
									maxLength={100}
									placeholder={name}
									value={block.name}
									onChange={(event) => onChange({ name: event.target.value })}
									error={wrong("name")}
								/>
							</FieldWidth>
						</Row>
						<Row gap="l" alignItems="end" flexWrap>
							<Choice
								label="Type"
								value={block.type}
								choices={QUESTIONS}
								onChange={(next) => {
									const type = next as BlockType;
									onChange({
										type,
										choices: block.choices || blockOf(0, type).choices,
									});
								}}
							/>
							{mayRequire(block.type) && (
								<Switch
									label="Required"
									checked={block.required}
									onCheckedChange={(required) => onChange({ required })}
								/>
							)}
						</Row>
					</>
				)}
				<Row gap="2xs" alignItems="center">
					<Button size="sm" variant="secondary" onClick={onDone}>
						Done
					</Button>
					<Button
						size="sm"
						variant="ghost"
						shape="square"
						icon={<CopyIcon />}
						aria-label={`Copy ${title}`}
						onClick={onCopy}
					/>
					<Button
						size="sm"
						variant="ghost"
						shape="square"
						icon={<TrashIcon />}
						aria-label={`Delete ${title}`}
						onClick={onDelete}
					/>
				</Row>
			</Stack>
		</OpenBlock>
	);
}
