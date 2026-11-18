/**
 * The site's forms (API.md §5.65): each form, where its page posts it and
 * how many submissions it keeps; and what people wrote, the inbox and the
 * spam apart, newest first. What people wrote is read only by a role that
 * holds `form_submission:read`; anyone else sees the counts alone, and why.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Card, CardTabs, Mono } from "../../components/cards.tsx";
import { RowsTable } from "../../components/rows-table.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import type { FormSubmissionRow } from "../../lib/api.ts";
import { formatCount } from "../../lib/format.ts";
import { formSubmissions, forms } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";

const when = new Intl.DateTimeFormat("en", {
	month: "short",
	day: "numeric",
	hour: "numeric",
	minute: "2-digit",
});

const SPAM = { honeypot: "honeypot", turnstile: "Turnstile", content: "links" } as const;

export function Forms() {
	return (
		<>
			<PageHeader title="Forms" />
			<PageBody>
				<Asked fallback={<Placeholder height="list" />}>
					<FormsList />
				</Asked>
			</PageBody>
		</>
	);
}

function FormsList() {
	const project = useProject();
	const { data } = useSuspenseQuery(forms(project.id));
	if (!data)
		return (
			<Nothing
				title="Forms are not set up"
				description="This deployment binds no FORMS object, so no form takes submissions."
			/>
		);
	if (data.results.length === 0)
		return (
			<Nothing
				title="No forms yet"
				description="Make one with POST /v0/forms, or ask your agent to with save_form. A page then posts it to /_p/f/<id>."
			/>
		);
	return (
		<Stack gap="l">
			<Card title="Forms" wide>
				<RowsTable
					columns={["form", "action", "inbox", "spam", "agents'", "kept"]}
					types={["text", "text", "integer", "integer", "integer", "text"]}
					rows={data.results.map((form) => [
						form.enabled ? form.name : `${form.name} (off)`,
						form.action,
						formatCount(form.submissions?.inbox ?? 0),
						formatCount(form.submissions?.spam ?? 0),
						formatCount(form.submissions?.agent ?? 0),
						`${form.retention_days} days`,
					])}
				/>
			</Card>
			<Submissions />
		</Stack>
	);
}

function Submissions() {
	const [view, setView] = useState<"inbox" | "spam">("inbox");
	return (
		<Card
			title="Submissions"
			wide
			aside={
				<CardTabs
					tabs={[
						{ value: "inbox", label: "Inbox" },
						{ value: "spam", label: "Spam" },
					]}
					value={view}
					onChange={setView}
				/>
			}
		>
			<Asked fallback={<Placeholder height="list" />}>
				<SubmissionRows view={view} />
			</Asked>
		</Card>
	);
}

/** A submission's values in a line: `name: value`, each field in its order. */
const valuesText = (row: FormSubmissionRow) =>
	row.values === null
		? "(sealed under a key this deployment no longer holds)"
		: row.fields
				.map((field) => {
					const value = row.values?.[field];
					return `${field}: ${Array.isArray(value) ? value.join(", ") : (value ?? "")}`;
				})
				.join(" · ");

function SubmissionRows({ view }: { view: "inbox" | "spam" }) {
	const project = useProject();
	const { data } = useSuspenseQuery(formSubmissions(project.id, view));
	if (!data)
		return (
			<Text tone="muted">
				Your role reads the counts, not what people wrote: that needs{" "}
				<Mono>form_submission:read</Mono>.
			</Text>
		);
	if (data.results.length === 0)
		return (
			<Text tone="muted">
				{view === "spam"
					? "No spam kept. Spam is kept 30 days unless a form says, and never sent on."
					: "No submissions yet."}
			</Text>
		);
	return (
		<Stack gap="s">
			{data.results.map((row) => (
				<Stack key={row.id} gap="xs">
					<Row flexWrap alignItems="center" gap="s">
						<Text variant="small" tone="muted">
							{when.format(new Date(row.submitted_at))} · {row.form}
						</Text>
						{row.agent ? <Badge variant="secondary">agent</Badge> : null}
						{row.spam ? <Badge variant="secondary">spam: {SPAM[row.spam]}</Badge> : null}
					</Row>
					<Text>{valuesText(row)}</Text>
				</Stack>
			))}
		</Stack>
	);
}
