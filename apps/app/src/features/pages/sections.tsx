/**
 * A landing page's sections, built by hand (API.md §5.68): each a section
 * slot of the site's landing route, dragged in from a palette or pressed to
 * add it, put in order (`lib/drag-list.ts`), and pressed to fill in its
 * props as a form, the props editor's own fields. Closed, a section says its
 * first words, and what still has to be filled in.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { TrashIcon } from "@phosphor-icons/react";
import { FORM_SECTION } from "@plovent/schema/forms";
import { Row, Stack, Text } from "@plovent/ui";
import { useState } from "react";

import { OneLine } from "../../components/bits.tsx";
import {
	BuilderColumns,
	Canvas,
	DragEnds,
	DragRow,
	MoveButtons,
	OpenBlock,
	OpensBlock,
	PaletteItem,
} from "../../components/drag-list.tsx";
import { Problem } from "../../components/form-parts.tsx";
import type { SlotField } from "../../lib/api.ts";
import { movedTo, useDragList } from "../../lib/drag-list.ts";
import { formatPlural } from "../../lib/format.ts";
import { useProject } from "../../lib/search.ts";
import { SlotFormFields } from "../slots/slot-form.tsx";
import { problemsOf, type Values, valuesOf } from "../slots/values.ts";

/** A section as the editor holds it: its slot, and its form's values. */
export interface SectionShown {
	/** The editor's own key for it, kept as it moves. */
	key: number;
	slot: string;
	values: Values;
}

let keys = 0;
export const newKey = () => ++keys;

/** A slot's name to read: "section.big-hero" is "Big hero". */
export function sectionName(slot: string): string {
	if (slot === FORM_SECTION) return "Form";
	const words = slot
		.replace(/^section\./, "")
		.replace(/[._-]+/g, " ")
		.trim();
	return words ? words.charAt(0).toUpperCase() + words.slice(1) : slot;
}

/** The first words written in a section, to tell it from another of its slot. */
export function firstWords(fields: readonly SlotField[], values: Values): string {
	for (const field of fields) {
		const value = values[field.name];
		if (field.name === "form" && field.kind === "enum")
			return field.options?.find((option) => option.value === value)?.label ?? "";
		if ((field.kind === "text" || field.kind === "textarea") && typeof value === "string") {
			if (value.trim()) return value.trim();
		}
	}
	return "";
}

export function SectionsBuilder({
	sections,
	offered,
	fieldsOf,
	onChange,
}: {
	sections: readonly SectionShown[];
	/** The landing route's section slots. */
	offered: readonly string[];
	fieldsOf: (slot: string) => readonly SlotField[];
	onChange: (change: (sections: SectionShown[]) => SectionShown[]) => void;
}) {
	const project = useProject();
	/** The section open to be filled in. */
	const [open, setOpen] = useState<number | null>(null);
	const [gone, setGone] = useState<{ section: SectionShown; at: number } | null>(null);
	const nameOf = (at: number) => `${sectionName(sections[at]?.slot ?? "")}, section ${at + 1}`;
	const putIn = (section: SectionShown, gap: number) =>
		onChange((now) => [...now.slice(0, gap), section, ...now.slice(gap)]);
	const add = (slot: string, gap: number) => {
		const section = { key: newKey(), slot, values: valuesOf(fieldsOf(slot), null) };
		putIn(section, gap);
		setOpen(section.key);
		drag.say(`${sectionName(slot)} added, ${gap + 1} of ${sections.length + 1}.`);
	};
	const drag = useDragList<string>({
		keys: sections.map((section) => section.key),
		nameOf,
		onMove: (from, gap) => onChange((now) => movedTo(now, from, gap)),
		onAdd: add,
	});
	if (offered.length === 0 && sections.length === 0)
		return (
			<Text variant="small" tone="muted">
				The landing route has no sections: a developer adds them.
			</Text>
		);
	return (
		<Stack gap="s">
			<BuilderColumns
				above
				palette={offered.map((slot) => (
					<PaletteItem
						key={slot}
						label={sectionName(slot)}
						onPointerDown={drag.holdNew(slot)}
						onClick={() => {
							if (drag.wasDragged()) return;
							// After the section open, where the person is; else last.
							const at = sections.findIndex((section) => section.key === open);
							add(slot, at < 0 ? sections.length : at + 1);
						}}
					/>
				))}
			>
				<Canvas
					ref={drag.list}
					empty={sections.length === 0 ? "Drag a section here, or press one to add it." : null}
					over={drag.over}
				>
					{sections.map((section, at) => {
						const fields = fieldsOf(section.slot);
						const wrong = problemsOf(fields, section.values).size;
						const isOpen = open === section.key;
						const words = firstWords(fields, section.values);
						return (
							<DragRow
								key={section.key}
								{...drag.row(at)}
								look={isOpen ? "open" : wrong > 0 ? "wrong" : "block"}
							>
								{isOpen ? (
									<OpenBlock>
										<Stack gap="s">
											<Text weight="medium">{sectionName(section.slot)}</Text>
											<SlotFormFields
												fields={fields}
												values={section.values}
												project={project.id}
												onChange={(values) =>
													onChange((now) =>
														now.map((one) => (one.key === section.key ? { ...one, values } : one)),
													)
												}
											/>
											<Row gap="2xs" alignItems="center">
												<Button
													size="sm"
													variant="secondary"
													onClick={() => {
														setOpen(null);
														drag.focusRow(section.key);
													}}
												>
													Done
												</Button>
												<MoveButtons {...drag.steps(at)} />
												<Button
													size="sm"
													variant="ghost"
													shape="square"
													icon={<TrashIcon />}
													aria-label={`Remove ${nameOf(at)}`}
													onClick={() => {
														onChange((now) => now.filter((one) => one.key !== section.key));
														setGone({ section, at });
														setOpen(null);
													}}
												/>
											</Row>
										</Stack>
									</OpenBlock>
								) : (
									<OpensBlock label={`Edit ${nameOf(at)}`} onClick={() => setOpen(section.key)}>
										<Text weight="medium">{sectionName(section.slot)}</Text>
										{words && (
											<Text variant="small" tone="muted">
												<OneLine>{words}</OneLine>
											</Text>
										)}
										{wrong > 0 && (
											<Problem>{formatPlural(wrong, "field")} to fill in or fix</Problem>
										)}
									</OpensBlock>
								)}
							</DragRow>
						);
					})}
				</Canvas>
			</BuilderColumns>
			{gone && (
				<Row gap="xs" alignItems="center">
					<Text variant="small" tone="muted">
						{sectionName(gone.section.slot)} removed.
					</Text>
					<Button
						size="sm"
						variant="ghost"
						onClick={() => {
							putIn(gone.section, gone.at);
							setGone(null);
							drag.say(`${sectionName(gone.section.slot)} put back.`);
						}}
					>
						Undo
					</Button>
				</Row>
			)}
			<DragEnds {...drag.ends} name={drag.ends.name ?? (drag.adding && sectionName(drag.adding))} />
		</Stack>
	);
}
