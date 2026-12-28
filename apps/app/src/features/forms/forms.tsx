/**
 * The site's forms (API.md §5.65): each form, where its page posts it and
 * how many submissions it keeps; and what people wrote, the inbox and the
 * spam apart, newest first. What people wrote is read only by a role that
 * holds `form_submission:read`; anyone else sees the counts alone, and why.
 * A person who may (`form:write`) builds a form here, changes it, turns it on
 * or off, and copies the HTML that puts it on the site (`form-editor.tsx`).
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Table } from "@cloudflare/kumo/components/table";
import { PlusIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Breaks } from "../../components/bits.tsx";
import { Card, CardTabs, Facts, Mono } from "../../components/cards.tsx";
import { Choice } from "../../components/choice.tsx";
import { Capped, CopyButton } from "../../components/list-tools.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Nothing, Placeholder } from "../../components/states.tsx";
import { changeForm, type FormSummary, mayChange } from "../../lib/api.ts";
import { formatAgo, formatCount, formatMoment, formatPlural } from "../../lib/format.ts";
import { formSubmissions, forms, pageSections } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { FormEditor, FormMarkup } from "./form-editor.tsx";

const SPAM = { honeypot: "honeypot", turnstile: "Turnstile", content: "links" } as const;

/** What the page has open over its list: a new form, one being changed, or one's HTML. */
type Open = { at: "new" } | { at: "edit" | "markup"; form: FormSummary };

export function Forms() {
	const [open, setOpen] = useState<Open | null>(null);
	const writes = mayChange("form:write");
	return (
		<>
			<PageHeader
				title="Forms"
				description="Forms on your site's own pages, their submissions kept here with spam set apart."
			>
				{writes && (
					<Button
						size="sm"
						variant="primary"
						icon={<PlusIcon />}
						disabled={open !== null && open.at !== "markup"}
						onClick={() => setOpen({ at: "new" })}
					>
						New form
					</Button>
				)}
			</PageHeader>
			<PageBody>
				<Asked
					fallback={
						<Card title="Forms" wide>
							<Placeholder height="list" />
						</Card>
					}
				>
					<FormsList open={open} setOpen={setOpen} writes={writes} />
				</Asked>
			</PageBody>
		</>
	);
}

function FormsList({
	open,
	setOpen,
	writes,
}: {
	open: Open | null;
	setOpen: (open: Open | null) => void;
	writes: boolean;
}) {
	const project = useProject();
	const queryClient = useQueryClient();
	const { data } = useSuspenseQuery(forms(project.id));
	const turn = useMutation({
		mutationFn: (form: FormSummary) => changeForm(project.id, form.id, { enabled: !form.enabled }),
		onSuccess: () =>
			Promise.all([
				queryClient.invalidateQueries({ queryKey: forms(project.id).queryKey, exact: true }),
				queryClient.invalidateQueries({ queryKey: pageSections(project.id).queryKey, exact: true }),
			]),
	});
	if (!data)
		return (
			<Card title="Forms" wide>
				<Nothing
					title="Forms are not set up"
					description="This deployment binds no FORMS object, so no form takes submissions."
				/>
			</Card>
		);
	const panel = open && (
		<>
			{open.at === "markup" ? (
				<FormMarkup key={open.form.id} form={open.form} onClose={() => setOpen(null)} />
			) : (
				<FormEditor
					// One of its own for each form, so one's draft is never another's.
					key={open.at === "edit" ? open.form.id : "new"}
					form={open.at === "edit" ? open.form : null}
					taken={data.results.map((one) => one.id)}
					onSaved={(saved) => setOpen(open.at === "new" ? { at: "markup", form: saved } : null)}
					onCancel={() => setOpen(null)}
				/>
			)}
		</>
	);
	const keyless = !data.encryption && (
		<Banner
			variant="alert"
			title="Forms can't take submissions yet"
			description="What people write is kept sealed under ENCRYPTION_KEY, which this deployment hasn't set."
		/>
	);
	// A form being built has the page to itself.
	if (open && open.at !== "markup")
		return (
			<>
				{keyless}
				{panel}
			</>
		);
	if (data.results.length === 0)
		return (
			<>
				{keyless}
				{panel}
				<Card title="Forms" wide>
					<Nothing
						title="No forms yet"
						description="A form on your site posts to Plovent, which keeps what people wrote and can send it on."
						action={
							writes ? (
								!open && (
									<Button size="sm" variant="secondary" onClick={() => setOpen({ at: "new" })}>
										Make a form
									</Button>
								)
							) : (
								<Link href="https://plovent.com/docs/agents" target="_blank" rel="noreferrer">
									Connect an agent
								</Link>
							)
						}
					/>
				</Card>
			</>
		);
	return (
		<>
			{keyless}
			{panel}
			{turn.error && (
				<Banner variant="error" title="Not changed" description={turn.error.message} />
			)}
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
										<Row gap="2xs" alignItems="center" flexWrap>
											<Button
												size="sm"
												variant="ghost"
												aria-label={`HTML for ${form.name}`}
												onClick={() => setOpen({ at: "markup", form })}
											>
												Get the HTML
											</Button>
											{writes && (
												<>
													<Button
														size="sm"
														variant="ghost"
														aria-label={`Edit ${form.name}`}
														onClick={() => setOpen({ at: "edit", form })}
													>
														Edit
													</Button>
													<Button
														size="sm"
														variant="ghost"
														aria-label={`Turn ${form.enabled ? "off" : "on"} ${form.name}`}
														disabled={turn.isPending}
														onClick={() => turn.mutate(form)}
													>
														{form.enabled ? "Turn off" : "Turn on"}
													</Button>
												</>
											)}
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
