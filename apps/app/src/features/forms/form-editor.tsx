/**
 * A form made or changed on the Forms page (API.md §5.65), and the HTML
 * that puts it on the site. Its address is set once: a page posts to it.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Input } from "@cloudflare/kumo/components/input";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { FieldWidth, Snippet } from "../../components/bits.tsx";
import { Card, Mono } from "../../components/cards.tsx";
import { Choice } from "../../components/choice.tsx";
import { CopyButton } from "../../components/list-tools.tsx";
import { changeForm, createForm, type FormSummary } from "../../lib/api.ts";
import { forms } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { type Draft, draftOf, EMPTY, idFrom, idOf, inputOf, markupOf, problemsOf } from "./form.ts";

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
	const set = (change: Partial<Draft>) => setDraft((previous) => ({ ...previous, ...change }));
	const save = useMutation({
		mutationFn: () =>
			form
				? changeForm(project.id, form.id, inputOf(draft))
				: createForm(project.id, { id: idOf(draft), ...inputOf(draft) }),
		onSuccess: async (saved) => {
			await queryClient.invalidateQueries({ queryKey: forms(project.id).queryKey, exact: true });
			onSaved(saved);
		},
	});
	const problems = problemsOf(draft, form ? [] : taken);
	const ready = draft.name.trim() !== "" && Object.keys(problems).length === 0;
	return (
		<Card title={form ? `Edit ${form.name}` : "New form"} wide>
			<Stack gap="l">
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
				<Input
					label="Fields"
					description="The names of the fields to keep, with commas between. Any other is dropped. Left blank, every field your page sends is kept."
					placeholder="name, email, message"
					size="sm"
					value={draft.fields}
					onChange={(event) => set({ fields: event.target.value })}
					error={problems.fields}
				/>
				<Row gap="s" alignItems="start" flexWrap>
					<FieldWidth>
						<Input
							label="Page shown after sending"
							description="Left blank, people go back to the page they came from."
							placeholder="/thanks"
							size="sm"
							value={draft.redirect}
							onChange={(event) => set({ redirect: event.target.value })}
							error={problems.redirect}
						/>
					</FieldWidth>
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
				</Row>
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
				<Row gap="s" alignItems="center">
					<Button
						size="sm"
						variant="primary"
						loading={save.isPending}
						disabled={!ready}
						onClick={() => save.mutate()}
					>
						{form ? "Save" : "Make the form"}
					</Button>
					<Button size="sm" variant="ghost" disabled={save.isPending} onClick={onCancel}>
						Cancel
					</Button>
				</Row>
			</Stack>
		</Card>
	);
}

/** The HTML that puts a form on the site, and what the site needs to answer it. */
export function FormMarkup({ form, onClose }: { form: FormSummary; onClose: () => void }) {
	const html = markupOf(form);
	return (
		<Card
			title={`Put ${form.name} on your site`}
			wide
			aside={
				<Row gap="xs" alignItems="center">
					<CopyButton text={html} label="Copy the form's HTML" />
					<Button size="sm" variant="ghost" onClick={onClose}>
						Done
					</Button>
				</Row>
			}
		>
			<Stack gap="s">
				<Text variant="small" tone="muted" wrap="pretty">
					Paste this into a page and style it as you like. Your site answers{" "}
					<Mono>{form.action}</Mono> itself, so it needs Plovent on its server, as the TanStack
					Start and Astro plugins set up. A script tag alone isn't enough.
				</Text>
				<Snippet>{html}</Snippet>
			</Stack>
		</Card>
	);
}
