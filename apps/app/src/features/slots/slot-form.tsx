/**
 * A slot's props as a form (API.md §5.67): one field a prop, drawn from the
 * field kinds `GET /v0/slots/{key}/form` reads from the slot's schema. Text
 * with a counter against its limit; choices and the brand pack's tokens as
 * a pick; images uploaded here with their alt text, or kept; numbers,
 * switches and links; groups and lists. A locked prop is the code's, shown
 * and never sent; a prop the editor does not draw says so, for the agent.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
import { Switch } from "@cloudflare/kumo/components/switch";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation } from "@tanstack/react-query";
import { useId, useState } from "react";

import { Mono } from "../../components/cards.tsx";
import { FormPart, Problem } from "../../components/form-parts.tsx";
import { Grow, ImageFile } from "../../components/site-frame.tsx";
import { putSlotDraftAsset, type SlotField } from "../../lib/api.ts";
import { countOf, type ImageValue, problemOf, type Values } from "./values.ts";

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** The fields of a slot's form, each changing its own value. */
export function SlotFormFields({
	fields,
	values,
	onChange,
	project,
}: {
	fields: readonly SlotField[];
	values: Values;
	onChange: (values: Values) => void;
	project: string;
}) {
	return (
		<Stack gap="m">
			{fields.map((field) => (
				<FieldShown
					key={field.path}
					field={field}
					value={values[field.name]}
					project={project}
					onChange={(next) => onChange({ ...values, [field.name]: next })}
				/>
			))}
		</Stack>
	);
}

/** One field, by its kind. */
export function FieldShown({
	field,
	value,
	onChange,
	project,
}: {
	field: SlotField;
	value: unknown;
	onChange: (value: unknown) => void;
	project: string;
}) {
	const problem = problemOf(field, value);
	const description =
		[field.description, countOf(field, value)].filter(Boolean).join(" · ") || undefined;
	if (field.locked) {
		return (
			<Stack gap="xs">
				<Text variant="small" weight="semibold">
					{field.label}
				</Text>
				<Text variant="small" tone="muted">
					Set by the site's code, the same in every variant.
				</Text>
			</Stack>
		);
	}
	switch (field.kind) {
		case "text":
		case "url":
			return (
				<Input
					label={field.label}
					size="sm"
					type={field.kind === "url" ? "url" : "text"}
					value={typeof value === "string" ? value : ""}
					description={description}
					error={problem ?? undefined}
					onChange={(event) => onChange(event.target.value)}
				/>
			);
		case "textarea":
			return (
				<InputArea
					label={field.label}
					size="sm"
					rows={3}
					value={typeof value === "string" ? value : ""}
					description={description}
					error={problem ?? undefined}
					onValueChange={(next) => onChange(next)}
				/>
			);
		case "number":
		case "integer":
			return (
				<Input
					label={field.label}
					size="sm"
					type="number"
					inputMode={field.kind === "integer" ? "numeric" : "decimal"}
					value={typeof value === "number" || typeof value === "string" ? String(value) : ""}
					description={description}
					error={problem ?? undefined}
					onChange={(event) => onChange(event.target.value)}
				/>
			);
		case "boolean":
			return (
				<Switch
					label={field.label}
					checked={value === true}
					onCheckedChange={(checked) => onChange(checked)}
				/>
			);
		case "enum":
		case "token":
			return <ChoiceField field={field} value={value} onChange={onChange} problem={problem} />;
		case "image":
			return (
				<ImageField
					field={field}
					value={isRecord(value) ? (value as unknown as ImageValue) : null}
					onChange={onChange}
					project={project}
				/>
			);
		case "group":
			return (
				<FormPart>
					<Stack gap="s">
						<Text variant="small" weight="semibold">
							{field.label}
						</Text>
						<SlotFormFields
							fields={field.fields ?? []}
							values={isRecord(value) ? value : {}}
							onChange={onChange}
							project={project}
						/>
					</Stack>
				</FormPart>
			);
		case "list":
			return <ListField field={field} value={value} onChange={onChange} project={project} />;
		case "unsupported":
			return (
				<Stack gap="xs">
					<Text variant="small" weight="semibold">
						{field.label}
					</Text>
					<Text variant="small" tone="muted" wrap="pretty">
						Not editable here. {field.why} Ask the agent to change it.
					</Text>
				</Stack>
			);
	}
}

/** A pick of an `enum`'s choices, or of the brand pack's tokens. */
function ChoiceField({
	field,
	value,
	onChange,
	problem,
}: {
	field: SlotField;
	value: unknown;
	onChange: (value: unknown) => void;
	problem: string | null;
}) {
	const options = field.options ?? [];
	const at = options.findIndex((option) => option.value === value);
	return (
		<Stack gap="xs">
			<Select
				label={field.label}
				size="sm"
				value={at < 0 ? "" : String(at)}
				onValueChange={(next) => {
					const chosen = options[Number(next)];
					if (typeof next === "string" && chosen) onChange(chosen.value);
				}}
				items={options.map((option, index) => ({ value: String(index), label: option.label }))}
			>
				{options.map((option, index) => (
					<Select.Option key={String(option.value)} value={String(index)}>
						{option.label}
					</Select.Option>
				))}
			</Select>
			{field.kind === "token" && (
				<Text variant="small" tone="muted">
					One of the brand's {field.token_type ?? ""} tokens.
				</Text>
			)}
			{problem && <Problem>{problem}</Problem>}
		</Stack>
	);
}

/** A list's items, each its own field, added and taken off. */
function ListField({
	field,
	value,
	onChange,
	project,
}: {
	field: SlotField;
	value: unknown;
	onChange: (value: unknown) => void;
	project: string;
}) {
	const items = Array.isArray(value) ? value : [];
	const item = field.item;
	const problem = problemOf(field, items);
	if (!item) return null;
	const full = field.max_items !== undefined && items.length >= field.max_items;
	return (
		<FormPart>
			<Stack gap="s">
				<Text variant="small" weight="semibold">
					{field.label}
				</Text>
				{items.map((one, index) => (
					// A list's items have no identity of their own: their place is what they are.
					// oxlint-disable-next-line react/no-array-index-key
					<Row key={`${field.path}/${index}`} gap="xs" alignItems="end">
						<Grow>
							<FieldShown
								field={{
									...item,
									label: `${field.label} ${index + 1}`,
									path: `${field.path}/${index}`,
								}}
								value={one}
								project={project}
								onChange={(next) => onChange(items.map((old, at) => (at === index ? next : old)))}
							/>
						</Grow>
						<Button
							size="sm"
							variant="ghost"
							aria-label={`Remove ${field.label} ${index + 1}`}
							onClick={() => onChange(items.filter((_, at) => at !== index))}
						>
							Remove
						</Button>
					</Row>
				))}
				<Row gap="xs" alignItems="center">
					<Button
						size="sm"
						variant="secondary"
						disabled={full}
						onClick={() =>
							onChange([
								...items,
								item.kind === "group" ? {} : item.kind === "boolean" ? false : "",
							])
						}
					>
						Add
					</Button>
					{problem && <Problem>{problem}</Problem>}
				</Row>
			</Stack>
		</FormPart>
	);
}

/** A file's bytes as base64, as `put_asset` takes them. */
async function base64Of(file: File): Promise<string> {
	const bytes = new Uint8Array(await file.arrayBuffer());
	let binary = "";
	for (let i = 0; i < bytes.length; i += 0x8000) {
		binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
	}
	return btoa(binary);
}

/** The most an image may be, as the deployment keeps one: 2 MiB. */
const IMAGE_BYTES = 2 * 1024 * 1024;

/** An image prop: the one kept, or one uploaded here with its alt text. */
function ImageField({
	field,
	value,
	onChange,
	project,
}: {
	field: SlotField;
	value: ImageValue | null;
	onChange: (value: unknown) => void;
	project: string;
}) {
	const id = useId();
	const [file, setFile] = useState<File | null>(null);
	const [alt, setAlt] = useState(value?.alt ?? "");
	const upload = useMutation({
		mutationFn: async () => {
			if (!file) throw new Error("Choose an image first");
			if (file.size > IMAGE_BYTES) throw new Error("An image is at most 2 MB");
			return putSlotDraftAsset(project, {
				data: await base64Of(file),
				alt: alt.trim(),
				source: "uploaded",
			});
		},
		onSuccess: (kept) => {
			onChange({ id: kept.id, w: kept.w, h: kept.h, alt: alt.trim() });
			setFile(null);
		},
	});
	return (
		<FormPart>
			<Stack gap="s">
				<Text variant="small" weight="semibold">
					{field.label}
				</Text>
				{value ? (
					<Text variant="small" tone="muted">
						<Mono>{value.id.slice(0, 12)}…</Mono> · {value.w}×{value.h}
					</Text>
				) : (
					<Text variant="small" tone="muted">
						No image yet: the code's own shows.
					</Text>
				)}
				<ImageFile
					id={id}
					label="Upload a PNG, JPEG, WebP or AVIF, at most 2 MB, with no text in it"
					onFile={setFile}
				/>
				<Input
					label="Alt text"
					size="sm"
					maxLength={300}
					value={alt}
					description="What the image shows, for people who can't see it"
					error={value && alt.trim() === "" ? "Alt text is required" : undefined}
					onChange={(event) => {
						setAlt(event.target.value);
						if (value) onChange({ ...value, alt: event.target.value });
					}}
				/>
				<Row gap="xs" alignItems="center">
					<Button
						size="sm"
						variant="secondary"
						disabled={!file || alt.trim() === "" || upload.isPending}
						loading={upload.isPending}
						onClick={() => upload.mutate()}
					>
						Upload
					</Button>
					{upload.error && <Problem>{upload.error.message}</Problem>}
				</Row>
			</Stack>
		</FormPart>
	);
}
