/**
 * A form built or changed on the Forms page (API.md §5.65), and the HTML
 * that puts it on the site: its name and address, its blocks
 * (`form-builder.tsx`), and what it does with a submission. Its address is
 * set once: a page posts to it.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { Input } from "@cloudflare/kumo/components/input";
import { DEFAULT_SUCCESS_MESSAGE, MAX_SUCCESS_MESSAGE } from "@plovent/schema/forms";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { FormPreview } from "../../components/form-preview.tsx";
import { FieldWidth, Snippet } from "../../components/bits.tsx";
import { Card, Mono } from "../../components/cards.tsx";
import { Choice } from "../../components/choice.tsx";
import { CopyButton } from "../../components/list-tools.tsx";
import { changeForm, createForm, type FormSummary } from "../../lib/api.ts";
import { forms, pageSections } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { FormBuilder } from "./form-builder.tsx";
import {
	type Draft,
	draftOf,
	EMPTY,
	FORM_TEMPLATES,
	idFrom,
	idOf,
	inputOf,
	inTheWay,
	layoutOf,
	markupOf,
	type Problems,
	problemsOf,
	templateOf,
} from "./form.ts";

const AGENTS = {
	signed: "Agents that prove who they are",
	any: "Any agent",
	off: "No agents",
} as const;
const TURNSTILE = {
	auto: "Once your page uses it",
	required: "Always",
	off: "Never",
} as const;
const OTHERS = { drop: "Drop them", keep: "Keep them" } as const;

export function FormEditor({
	form,
	taken,
	onSaved,
	onCancel,
}: {
	/** The one changed; null for a new one. */
	form: FormSummary | null;
	/** The addresses other forms have. */
	taken: readonly string[];
	onSaved: (form: FormSummary) => void;
	onCancel: () => void;
}) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [draft, setDraft] = useState<Draft>(() => (form ? draftOf(form) : EMPTY));
	const [preview, setPreview] = useState(false);
	const set = (change: Partial<Draft>) => setDraft((previous) => ({ ...previous, ...change }));
	const save = useMutation({
		mutationFn: () =>
			form
				? changeForm(project.id, form.id, inputOf(draft))
				: createForm(project.id, { id: idOf(draft), ...inputOf(draft) }),
		onSuccess: async (saved) => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: forms(project.id).queryKey, exact: true }),
				queryClient.invalidateQueries({ queryKey: pageSections(project.id).queryKey, exact: true }),
			]);
			onSaved(saved);
		},
	});
	const problems = problemsOf(draft, form ? [] : taken);
	const wrong = inTheWay(draft, problems);
	return (
		<Card title={form ? `Edit ${form.name}` : "New form"} wide>
			<Stack gap="l">
				{!form && !preview && (
					<Choice
						label="Start from a template"
						value=""
						choices={Object.fromEntries(FORM_TEMPLATES.map((name) => [name, name]))}
						onChange={(name) => set(templateOf(name as (typeof FORM_TEMPLATES)[number]))}
					/>
				)}
				<Row gap="s" alignItems="start" flexWrap>
					<FieldWidth>
						<Input
							label="Name"
							placeholder="Contact"
							size="sm"
							maxLength={200}
							value={draft.name}
							onChange={(event) => set({ name: event.target.value })}
						/>
					</FieldWidth>
					<FieldWidth>
						<Input
							label="Address"
							description={
								form
									? "Set once: your page posts to it."
									: `Your page posts to /_p/f/${idOf(draft) || "…"}`
							}
							placeholder={idFrom(draft.name) || "contact"}
							size="sm"
							maxLength={64}
							disabled={form !== null}
							value={draft.id}
							onChange={(event) => set({ id: event.target.value })}
							error={problems.id}
						/>
					</FieldWidth>
				</Row>
				<Row gap="s">
					<Button
						size="sm"
						variant={preview ? "ghost" : "secondary"}
						onClick={() => setPreview(false)}
					>
						Build form
					</Button>
					<Button
						size="sm"
						variant={preview ? "secondary" : "ghost"}
						onClick={() => setPreview(true)}
						disabled={draft.blocks.length === 0}
					>
						Preview and test
					</Button>
				</Row>
				{preview ? (
					<TestForm draft={draft} />
				) : (
					<FormBuilder
						blocks={draft.blocks}
						button={draft.button}
						problems={problems.blocks}
						onBlocks={(change) =>
							setDraft((previous) => ({ ...previous, blocks: change(previous.blocks) }))
						}
						onButton={(button) => set({ button })}
					/>
				)}
				<Settings draft={draft} problems={problems} set={set} />
				{form?.layout && (
					<Text variant="small" tone="muted" wrap="pretty">
						Changes take effect immediately. If you change questions, update the HTML on your site
						and save and republish any landing pages using this form. Older versions may stop
						accepting answers.
					</Text>
				)}
				<Text variant="small" tone="muted" wrap="pretty">
					Don't use a form to collect health, financial account or children's data. Card and social
					security numbers are removed before anything is kept.
				</Text>
				{save.error && (
					<Banner
						variant="error"
						title={form ? "Not changed" : "Not made"}
						description={save.error.message}
					/>
				)}
				<Row gap="s" alignItems="center" flexWrap>
					<Button
						size="sm"
						variant="primary"
						loading={save.isPending}
						disabled={wrong !== null}
						onClick={() => save.mutate()}
					>
						{form ? "Save" : "Make the form"}
					</Button>
					<Button size="sm" variant="ghost" disabled={save.isPending} onClick={onCancel}>
						Cancel
					</Button>
					{wrong && (
						<Text variant="small" tone="muted">
							{wrong}
						</Text>
					)}
				</Row>
			</Stack>
		</Card>
	);
}

function TestForm({ draft }: { draft: Draft }) {
	const [sent, setSent] = useState(false);
	return (
		<Stack gap="s">
			<Text tone="muted" variant="small">
				Test answers stay in this preview.
			</Text>
			{sent ? (
				<>
					<output className="font-medium">
						{draft.redirect.trim()
							? `This form would open ${draft.redirect.trim()}.`
							: draft.successMessage.trim() || DEFAULT_SUCCESS_MESSAGE}
					</output>
					<Button size="sm" variant="secondary" onClick={() => setSent(false)}>
						Test again
					</Button>
				</>
			) : (
				<FormPreview layout={layoutOf(draft)} onSubmit={() => setSent(true)} />
			)}
		</Stack>
	);
}

/** What the form does with a submission. */
function Settings({
	draft,
	problems,
	set,
}: {
	draft: Draft;
	problems: Problems;
	set: (change: Partial<Draft>) => void;
}) {
	return (
		<Collapsible.Root>
			<Collapsible.DefaultTrigger>Settings</Collapsible.DefaultTrigger>
			<Collapsible.DefaultPanel>
				<Stack gap="m">
					<Row gap="s" alignItems="start" flexWrap>
						<FieldWidth>
							<Input
								label="Page shown after sending"
								description={
									draft.blocks.length
										? "Leave blank to show the confirmation message."
										: "Leave blank to return people to the page they came from."
								}
								placeholder="/thanks"
								size="sm"
								value={draft.redirect}
								onChange={(event) => set({ redirect: event.target.value })}
								error={problems.redirect}
							/>
						</FieldWidth>
						{draft.blocks.length > 0 && (
							<FieldWidth>
								<Input
									label="Confirmation message"
									size="sm"
									placeholder={DEFAULT_SUCCESS_MESSAGE}
									maxLength={MAX_SUCCESS_MESSAGE}
									disabled={draft.redirect.trim() !== ""}
									value={draft.successMessage}
									onChange={(event) => set({ successMessage: event.target.value })}
								/>
							</FieldWidth>
						)}
						<FieldWidth>
							<Input
								label="Keep submissions for (days)"
								size="sm"
								inputMode="numeric"
								maxLength={3}
								value={draft.days}
								onChange={(event) => set({ days: event.target.value })}
								error={problems.days}
							/>
						</FieldWidth>
					</Row>
					<Row gap="l" alignItems="end" flexWrap>
						<Choice
							label="Turnstile check"
							value={draft.turnstile}
							choices={TURNSTILE}
							onChange={(turnstile) => set({ turnstile: turnstile as Draft["turnstile"] })}
						/>
						<Choice
							label="Accept from AI agents"
							value={draft.agents}
							choices={AGENTS}
							onChange={(agents) => set({ agents: agents as Draft["agents"] })}
						/>
						<Choice
							label="Fields your page sends that aren't here"
							value={draft.others}
							choices={
								draft.blocks.length ? { ...OTHERS, drop: "Reject unexpected answers" } : OTHERS
							}
							onChange={(others) => set({ others: others as Draft["others"] })}
						/>
					</Row>
					{draft.others === "drop" && draft.extras.length > 0 && (
						<Text variant="small" tone="muted" wrap="pretty">
							Also kept: <Mono>{draft.extras.join(", ")}</Mono>
						</Text>
					)}
				</Stack>
			</Collapsible.DefaultPanel>
		</Collapsible.Root>
	);
}

/** The HTML that puts a form on the site, and what the site needs to answer it. */
export function FormMarkup({ form, onClose }: { form: FormSummary; onClose: () => void }) {
	const [key, setKey] = useState("");
	const needsWidget =
		form.turnstile === "required" || (form.turnstile === "auto" && !!form.turnstile_seen_at);
	const siteKey = key.trim();
	const valid = /^[a-zA-Z0-9_-]+$/.test(siteKey);
	const html = needsWidget && !valid ? null : markupOf(form, needsWidget ? siteKey : undefined);
	return (
		<Card
			title={`Put ${form.name} on your site`}
			wide
			aside={
				<Row gap="xs" alignItems="center">
					{html && <CopyButton text={html} label="Copy the form's HTML" />}
					<Button size="sm" variant="ghost" onClick={onClose}>
						Done
					</Button>
				</Row>
			}
		>
			<Stack gap="s">
				<Text variant="small" tone="muted" wrap="pretty">
					Paste this into a page and style it as you like. If you change the form later, paste it
					again. Your site answers <Mono>{form.action}</Mono> itself, so it needs Plovent on its
					server, as the TanStack Start and Astro plugins set up. A script tag alone isn't enough.
				</Text>
				{needsWidget && (
					<Input
						label="Public Turnstile site key"
						placeholder="Site key"
						value={key}
						onChange={(event) => setKey(event.target.value)}
						description="Enter the public site key to generate the HTML. Set the matching secret as TURNSTILE_SECRET_KEY on your site’s Worker. Never paste the secret here."
						error={siteKey && !valid ? "Check the public site key." : undefined}
					/>
				)}
				{html && <Snippet>{html}</Snippet>}
			</Stack>
		</Card>
	);
}
