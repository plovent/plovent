/**
 * The site's forms (API.md §5.65): each form, where its page posts it and
 * how many submissions it keeps; and what people wrote, the inbox and the
 * spam apart, newest first. What people wrote is read only by a role that
 * holds `form_submission:read`; anyone else sees the counts alone, and why.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { Row, Stack, Text } from "@plovent/ui";
import { useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Breaks } from "../../components/bits.tsx";
import { Card, CardTabs, Facts, Mono } from "../../components/cards.tsx";
import { Choice } from "../../components/choice.tsx";
import { Capped, CopyButton } from "../../components/list-tools.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { formatAgo, formatCount, formatMoment, formatPlural } from "../../lib/format.ts";
import { formSubmissions, forms } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";

const SPAM = { honeypot: "honeypot", turnstile: "Turnstile", content: "links" } as const;

export function Forms() {
	return (
		<>
			<PageHeader
				title="Forms"
				description="Forms on your site's own pages, their submissions kept here with spam set apart."
			/>
			<PageBody>
				<Asked
					fallback={
						<Card title="Forms" wide>
							<Placeholder height="list" />
						</Card>
					}
				>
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
			<Card title="Forms" wide>
				<Nothing
					title="Forms are not set up"
					description="This deployment binds no FORMS object, so no form takes submissions."
				/>
			</Card>
		);
	if (data.results.length === 0)
		return (
			<Card title="Forms" wide>
				<Nothing
					title="No forms yet"
					description="A form on your site posts to Plovent, which keeps what people wrote and can send it on. Ask your agent to make one with save_form, or use POST /v0/forms; a page then posts it to /_p/f/<id>."
					action={
						<Link href="https://plovent.com/docs/agents" target="_blank" rel="noreferrer">
							Connect an agent
						</Link>
					}
				/>
			</Card>
		);
	return (
		<>
			<Card title="Forms" wide>
				<Table>
					<Table.Header>
						<Table.Row>
							<Table.Head>Form</Table.Head>
							<Table.Head className="text-end">Inbox</Table.Head>
							<Table.Head className="text-end">Spam</Table.Head>
							<Table.Head
								className="whitespace-nowrap text-end max-sm:hidden"
								title="Sent by an AI agent for someone"
							>
								By agents
							</Table.Head>
							<Table.Head className="whitespace-nowrap text-end max-sm:hidden">Kept for</Table.Head>
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{data.results.map((form) => (
							<Table.Row key={form.id}>
								<Table.Cell className="max-w-0 w-full">
									<Stack gap="2xs" minWidth="0">
										<Row gap="xs" alignItems="center" flexWrap>
											<Text weight="medium">
												<Breaks>{form.name}</Breaks>
											</Text>
											{!form.enabled && <Badge variant="secondary">Off</Badge>}
										</Row>
										<Row gap="2xs" alignItems="center" minWidth="0">
											<Text variant="small" tone="muted">
												<code>
													<Breaks>{form.action}</Breaks>
												</code>
											</Text>
											<CopyButton text={form.action} label={`Copy where ${form.name} is posted`} />
										</Row>
									</Stack>
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums">
									{formatCount(form.submissions?.inbox ?? 0)}
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums">
									{formatCount(form.submissions?.spam ?? 0)}
								</Table.Cell>
								<Table.Cell className="text-end tabular-nums max-sm:hidden">
									{formatCount(form.submissions?.agent ?? 0)}
								</Table.Cell>
								<Table.Cell className="whitespace-nowrap text-end max-sm:hidden">
									{formatPlural(form.retention_days, "day")}
								</Table.Cell>
							</Table.Row>
						))}
					</Table.Body>
				</Table>
			</Card>
			<Submissions forms={data.results} />
		</>
	);
}

function Submissions({ forms: made }: { forms: readonly { id: string; name: string }[] }) {
	const [view, setView] = useState<"inbox" | "spam">("inbox");
	const [form, setForm] = useState("all");
	return (
		<Card
			title="Submissions"
			wide
			aside={
				<Row gap="s" alignItems="center" flexWrap>
					{made.length > 1 && (
						<Choice
							quiet
							label="Form"
							value={form}
							choices={{
								all: "Every form",
								...Object.fromEntries(made.map((one) => [one.id, one.name])),
							}}
							onChange={setForm}
						/>
					)}
					<CardTabs
						tabs={[
							{ value: "inbox", label: "Inbox" },
							{ value: "spam", label: "Spam" },
						]}
						value={view}
						onChange={setView}
					/>
				</Row>
			}
		>
			<Asked fallback={<Placeholder height="list" />}>
				<SubmissionRows key={`${view} ${form}`} view={view} form={form} />
			</Asked>
		</Card>
	);
}

/** A submission's field as written; one with nothing in it as a dash. */
const written = (value: string | string[] | undefined) =>
	(Array.isArray(value) ? value.join(", ") : value) || "–";

function SubmissionRows({ view, form }: { view: "inbox" | "spam"; form: string }) {
	const project = useProject();
	const { data } = useSuspenseQuery(formSubmissions(project.id, view));
	if (!data)
		return (
			<Text tone="muted">
				Your role reads the counts, not what people wrote: that needs{" "}
				<Mono>form_submission:read</Mono>.
			</Text>
		);
	const rows = data.results.filter((row) => form === "all" || row.form === form);
	if (rows.length === 0)
		return (
			<Text tone="muted">
				{view === "spam"
					? "No spam kept. Spam is kept 30 days unless a form says, and never sent on."
					: "No submissions yet."}
			</Text>
		);
	return (
		<Stack gap="s">
			<Capped rows={rows} first={10}>
				{(shown) => (
					<Stack gap="l">
						{shown.map((row) => (
							<Stack key={row.id} gap="xs">
								<Row flexWrap alignItems="center" gap="s">
									<Text variant="small" tone="muted">
										<time dateTime={row.submitted_at} title={formatMoment(row.submitted_at)}>
											{formatAgo(row.submitted_at)}
										</time>{" "}
										· {row.form}
									</Text>
									{row.agent ? <Badge variant="secondary">By an agent</Badge> : null}
									{row.spam ? <Badge variant="secondary">Spam: {SPAM[row.spam]}</Badge> : null}
								</Row>
								{row.values === null ? (
									<Text variant="small" tone="muted">
										Sealed under a key this deployment no longer holds.
									</Text>
								) : (
									<Facts
										facts={row.fields.map((field) => ({
											label: field,
											value: <Breaks>{written(row.values?.[field])}</Breaks>,
										}))}
									/>
								)}
							</Stack>
						))}
					</Stack>
				)}
			</Capped>
			{data.next !== null && (
				<Text variant="small" tone="muted">
					The latest {formatCount(data.results.length)}. The rest are read through the API.
				</Text>
			)}
		</Stack>
	);
}
