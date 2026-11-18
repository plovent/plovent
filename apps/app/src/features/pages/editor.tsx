/**
 * A landing page's editor (API.md §5.68): the page's title, description,
 * canonical and whether search engines may index it; its sections, each a
 * section slot of the site's landing route with its props as a form (the
 * props editor's own fields); its checks; asking a person to make it live;
 * its versions, any put back; and the page itself, framed, on the site's
 * own landing route.
 *
 * The preview is the site's: a preview link the API signs for this version,
 * opened in a frame through an editor's session (§5.67), so the site's
 * Worker lets this origin alone frame it. Nothing is shown to a visitor
 * until a person approves the change request a submission makes.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Badge } from "@cloudflare/kumo/components/badge";
import { Button } from "@cloudflare/kumo/components/button";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { Switch } from "@cloudflare/kumo/components/switch";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useRef, useState } from "react";
import * as v from "valibot";

import { Card, Mono } from "../../components/cards.tsx";
import { Problem } from "../../components/form-parts.tsx";
import { EditorColumns, SiteFrame } from "../../components/site-frame.tsx";
import { PageHeader } from "../../components/shell.tsx";
import { Asked, Placeholder } from "../../components/states.tsx";
import {
	ApiError,
	createPage,
	openEditSession,
	type PageCheck,
	type PageRow,
	type PageSection,
	previewPage,
	savePage,
	type SlotField,
	submitPage,
} from "../../lib/api.ts";
import { formatAgo } from "../../lib/format.ts";
import { page as pageQuery, pageSections, pages, pageVersions } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { SlotFormFields } from "../slots/slot-form.tsx";
import { problemsOf, propsOf, type Values, valuesOf } from "../slots/values.ts";
import { SLUG, StatusBadge } from "./pages.tsx";

export const PageEditorSearch = v.object({
	id: v.fallback(v.optional(v.pipe(v.string(), v.regex(/^pg_[0-9a-f]{24}$/u))), undefined),
	slug: v.fallback(v.optional(v.pipe(v.string(), v.regex(SLUG))), undefined),
	title: v.fallback(v.optional(v.pipe(v.string(), v.maxLength(120))), undefined),
});

const route = getRouteApi("/pages/edit");

const UP = { href: "/pages", label: "Pages" };

/** A section as the editor holds it: its slot, and its form's values. */
interface SectionShown {
	/** The editor's own key for it, kept as it moves. */
	key: number;
	slot: string;
	values: Values;
}

/** The page as the editor holds it. */
interface Draft {
	title: string;
	description: string;
	canonical: string;
	indexable: boolean;
	sections: SectionShown[];
}

let keys = 0;

/** A section's props, as sent: each field's but the locked ones and those the editor does not draw. */
export function sectionsOf(
	sections: readonly SectionShown[],
	fieldsOf: (slot: string) => readonly SlotField[],
): PageSection[] {
	return sections.map((one) => ({
		slot: one.slot,
		props: propsOf(fieldsOf(one.slot), one.values),
	}));
}

export function PageEditor() {
	const search = route.useSearch();
	return (
		<>
			<PageHeader
				title={search.id ? "Edit page" : `New page${search.slug ? ` /${search.slug}` : ""}`}
				up={UP}
				description="Compose the page from the site's own sections. Saving makes a version no visitor sees; a person approves it going live."
			/>
			<Asked fallback={<Placeholder height="list" />}>
				{search.id ? (
					<Existing id={search.id} />
				) : search.slug ? (
					<Editor
						key="new"
						page={null}
						slug={search.slug}
						start={{
							title: search.title ?? "",
							description: "",
							canonical: "",
							indexable: false,
							sections: [],
						}}
					/>
				) : (
					<Text tone="muted">Start a page from the Pages list, by its slug and title.</Text>
				)}
			</Asked>
		</>
	);
}

/** A saved page, read, its newest version the editor's start. */
function Existing({ id }: { id: string }) {
	const project = useProject();
	const { data } = useSuspenseQuery(pageQuery(project.id, id));
	const content = data.version?.content;
	const { data: sections } = useSuspenseQuery(pageSections(project.id));
	const fieldsOf = (slot: string) =>
		sections.sections.find((one) => one.slot === slot)?.fields ?? [];
	return (
		<Editor
			// A new version saved starts the editor again from it.
			key={`${data.id}:${data.latest}`}
			page={data}
			slug={data.slug}
			start={{
				title: content?.title ?? "",
				description: content?.description ?? "",
				canonical: content?.canonical ?? "",
				indexable: content?.indexable ?? false,
				sections: (content?.sections ?? []).map((one) => ({
					key: ++keys,
					slot: one.slot,
					values: valuesOf(fieldsOf(one.slot), one.props),
				})),
			}}
		/>
	);
}

/** Whether an error is the API saying a newer version was saved meanwhile. */
const stale = (error: unknown) => error instanceof ApiError && error.body?.code === "page_stale";

function Editor({ page, slug, start }: { page: PageRow | null; slug: string; start: Draft }) {
	const project = useProject();
	const navigate = route.useNavigate();
	const queryClient = useQueryClient();
	const { data: sections } = useSuspenseQuery(pageSections(project.id));
	const { data: list } = useSuspenseQuery(pages(project.id));
	const [draft, setDraft] = useState<Draft>(start);
	const [note, setNote] = useState("");
	const [adding, setAdding] = useState(sections.sections[0]?.slot ?? "");
	const fieldsOf = (slot: string) =>
		sections.sections.find((one) => one.slot === slot)?.fields ?? [];
	const change = (next: Partial<Draft>) => setDraft((previous) => ({ ...previous, ...next }));
	const problems = draft.sections.reduce(
		(count, one) => count + problemsOf(fieldsOf(one.slot), one.values).size,
		0,
	);
	const move = (index: number, by: -1 | 1) => {
		const next = [...draft.sections];
		const [one] = next.splice(index, 1);
		if (!one) return;
		next.splice(index + by, 0, one);
		change({ sections: next });
	};
	const refresh = () => queryClient.invalidateQueries({ queryKey: ["pages", project.id] });

	const save = useMutation({
		mutationFn: async () => {
			const body = {
				title: draft.title.trim(),
				description: draft.description.trim(),
				canonical: draft.canonical.trim() === "" ? null : draft.canonical.trim(),
				indexable: draft.indexable,
				sections: sectionsOf(draft.sections, fieldsOf),
				...(note.trim() ? { note: note.trim() } : {}),
			};
			return page
				? savePage(project.id, page.id, { expected_version: page.latest, ...body })
				: createPage(project.id, { slug, ...body });
		},
		onSuccess: async (saved) => {
			setNote("");
			await refresh();
			if (!page) void navigate({ search: { id: saved.id } });
		},
	});

	return (
		<EditorColumns>
			<Card title="Page" wide>
				<Stack gap="m">
					{page && (
						<Row gap="s" flexWrap alignItems="center">
							<Mono>{page.path ?? page.slug}</Mono>
							<StatusBadge status={page.status} />
							<Text variant="small" tone="muted">
								version {page.latest}
								{page.live !== null ? `, live at ${page.live}` : ""}
							</Text>
						</Row>
					)}
					<Input
						label="Title"
						size="sm"
						maxLength={120}
						value={draft.title}
						description={`${[...draft.title].length}/120`}
						error={draft.title.trim() === "" ? "Required" : undefined}
						onChange={(event) => change({ title: event.target.value })}
					/>
					<InputArea
						label="Description"
						size="sm"
						rows={2}
						maxLength={320}
						value={draft.description}
						description={`${[...draft.description].length}/320 · what search results and shares show`}
						onValueChange={(next) => change({ description: next })}
					/>
					<Input
						label="Canonical"
						size="sm"
						placeholder="Its own address unless set"
						value={draft.canonical}
						description="An https:// address, or a path on the site"
						onChange={(event) => change({ canonical: event.target.value })}
					/>
					<Switch
						label="Indexable"
						checked={draft.indexable}
						onCheckedChange={(checked) => change({ indexable: checked })}
					/>
					<Text variant="small" tone="muted" wrap="pretty">
						Out of search unless a person marks it indexable, which applies once its version is
						approved. A paid landing page is usually best left out.
					</Text>
					<Stack gap="s">
						<Text weight="semibold">Sections</Text>
						{draft.sections.length === 0 && (
							<Text variant="small" tone="muted">
								No sections yet: add one below.
							</Text>
						)}
						{draft.sections.map((section, index) => (
							<Card
								key={section.key}
								title={`${index + 1}. ${section.slot}`}
								aside={
									<Row gap="xs">
										<Button
											size="sm"
											variant="ghost"
											disabled={index === 0}
											aria-label={`Move section ${index + 1} up`}
											onClick={() => move(index, -1)}
										>
											Up
										</Button>
										<Button
											size="sm"
											variant="ghost"
											disabled={index === draft.sections.length - 1}
											aria-label={`Move section ${index + 1} down`}
											onClick={() => move(index, 1)}
										>
											Down
										</Button>
										<Button
											size="sm"
											variant="ghost"
											aria-label={`Remove section ${index + 1}`}
											onClick={() =>
												change({
													sections: draft.sections.filter((one) => one.key !== section.key),
												})
											}
										>
											Remove
										</Button>
									</Row>
								}
							>
								<SlotFormFields
									fields={fieldsOf(section.slot)}
									values={section.values}
									project={project.id}
									onChange={(values) =>
										change({
											sections: draft.sections.map((one) =>
												one.key === section.key ? { ...one, values } : one,
											),
										})
									}
								/>
							</Card>
						))}
						{sections.sections.length > 0 ? (
							<Row gap="xs" alignItems="end" flexWrap>
								<Select
									label="Section"
									size="sm"
									value={adding}
									onValueChange={(next) => typeof next === "string" && setAdding(next)}
									items={sections.sections.map((one) => ({ value: one.slot, label: one.slot }))}
								>
									{sections.sections.map((one) => (
										<Select.Option key={one.slot} value={one.slot}>
											{one.slot}
										</Select.Option>
									))}
								</Select>
								<Button
									size="sm"
									variant="secondary"
									disabled={adding === ""}
									onClick={() =>
										change({
											sections: [
												...draft.sections,
												{ key: ++keys, slot: adding, values: valuesOf(fieldsOf(adding), null) },
											],
										})
									}
								>
									Add section
								</Button>
							</Row>
						) : (
							<Text variant="small" tone="muted">
								The landing route has no sections: a developer adds them.
							</Text>
						)}
					</Stack>
					<InputArea
						label="What the change is for"
						size="sm"
						rows={2}
						maxLength={2000}
						value={note}
						description="Kept with the version, for whoever approves it"
						onValueChange={setNote}
					/>
					<Row gap="xs" alignItems="center" flexWrap>
						<Button
							size="sm"
							variant="primary"
							disabled={
								problems > 0 ||
								draft.title.trim() === "" ||
								draft.sections.length === 0 ||
								save.isPending
							}
							loading={save.isPending}
							onClick={() => save.mutate()}
						>
							{page ? "Save a new version" : "Save"}
						</Button>
						{problems > 0 && <Problem>Fix the fields marked first</Problem>}
					</Row>
					{save.error &&
						(stale(save.error) ? (
							<Banner
								variant="error"
								title="Someone saved a newer version"
								description="Reload this page to edit the newest version: what you changed here is not saved."
							/>
						) : (
							<Banner variant="error" title="Not saved" description={save.error.message} />
						))}
				</Stack>
			</Card>
			<Stack gap="m">
				{page?.version && <Checks checks={page.version.checks} />}
				{page?.version && <Submit page={page} onDone={refresh} />}
				{page && <Versions page={page} onDone={refresh} />}
				{page && <Preview page={page} hosts={list.hosts} />}
			</Stack>
		</EditorColumns>
	);
}

const CHECK_BADGE: Record<PageCheck["status"], "success" | "warning" | "error"> = {
	pass: "success",
	warn: "warning",
	fail: "error",
};

/** The newest version's checks, a failed one first and said plainly. */
function Checks({ checks }: { checks: readonly PageCheck[] }) {
	const failed = checks.filter((one) => one.status === "fail");
	const order = { fail: 0, warn: 1, pass: 2 } as const;
	return (
		<Card title="Checks" wide>
			<Stack gap="s">
				{failed.length > 0 && (
					<Banner
						variant="error"
						title={`${failed.length === 1 ? "A check" : `${failed.length} checks`} failed`}
						description="Change the page and save it again: a version with a failed check is never asked to go live."
					/>
				)}
				{[...checks]
					.sort((a, b) => order[a.status] - order[b.status])
					.map((one) => (
						<Stack key={one.id} gap="xs">
							<Row gap="s" alignItems="center" flexWrap>
								<Badge variant={CHECK_BADGE[one.status]}>{one.status}</Badge>
								<Text weight="semibold">{one.name}</Text>
							</Row>
							<Text variant="small" tone="muted" wrap="pretty">
								{one.detail}
							</Text>
						</Stack>
					))}
			</Stack>
		</Card>
	);
}

/** The newest version asked of a person to go live: a change request, whoever asks. */
function Submit({ page, onDone }: { page: PageRow; onDone: () => Promise<unknown> }) {
	const project = useProject();
	const [note, setNote] = useState("");
	const failed = page.version?.worst === "fail";
	const live = page.live === page.latest;
	const submit = useMutation({
		mutationFn: () =>
			submitPage(project.id, page.id, {
				version: page.latest,
				...(note.trim() ? { note: note.trim() } : {}),
			}),
		onSuccess: () => onDone(),
	});
	return (
		<Card title="Ask to go live" wide>
			<Stack gap="s">
				{page.request && (
					<Text variant="small" wrap="pretty">
						Waiting for approval:{" "}
						<Link href={page.request.approve_url ?? `/approvals/${page.request.id}`}>
							#{page.request.id} (version {page.request.version})
						</Link>
					</Text>
				)}
				<Input
					label="Note for whoever approves it"
					size="sm"
					maxLength={2000}
					value={note}
					onChange={(event) => setNote(event.target.value)}
				/>
				<Row gap="xs" alignItems="center">
					<Button
						size="sm"
						variant="secondary"
						disabled={failed || live || submit.isPending}
						loading={submit.isPending}
						onClick={() => submit.mutate()}
					>
						Submit for approval
					</Button>
					{failed && <Problem>A check failed: change the page first</Problem>}
					{live && !failed && (
						<Text variant="small" tone="muted">
							This version is live.
						</Text>
					)}
				</Row>
				{submit.data && (
					<Banner
						variant="default"
						title={`Change request #${submit.data.request.id} made`}
						description="A person who decides change requests makes it live by approving it. Nothing changes for visitors until then."
					/>
				)}
				{submit.error && (
					<Banner variant="error" title="Not submitted" description={submit.error.message} />
				)}
			</Stack>
		</Card>
	);
}

/** The versions kept, newest first: any older one put back, by saving from it and asking for that. */
function Versions({ page, onDone }: { page: PageRow; onDone: () => Promise<unknown> }) {
	const project = useProject();
	const { data } = useSuspenseQuery(pageVersions(project.id, page.id));
	const restore = useMutation({
		mutationFn: async (from: number) => {
			const saved = await savePage(project.id, page.id, {
				expected_version: page.latest,
				from,
				note: `Version ${from} put back`,
			});
			return submitPage(project.id, page.id, {
				version: saved.latest,
				note: `Put version ${from} back`,
			});
		},
		onSettled: () => onDone(),
	});
	return (
		<Card title="Versions" wide>
			<Stack gap="s">
				{data.results.map((one) => (
					<Row key={one.version} gap="s" alignItems="center" flexWrap>
						<Text weight="semibold">Version {one.version}</Text>
						{one.version === page.live && <Badge variant="success">live</Badge>}
						{one.worst === "fail" && <Badge variant="error">checks failed</Badge>}
						<Text variant="small" tone="muted">
							{one.by.label} {formatAgo(one.at)}
							{one.from !== null ? ` · from version ${one.from}` : ""}
						</Text>
						{one.version !== page.latest && one.worst !== "fail" && (
							<Button
								size="sm"
								variant="ghost"
								aria-label={`Restore version ${one.version}`}
								disabled={restore.isPending}
								onClick={() => restore.mutate(one.version)}
							>
								Restore
							</Button>
						)}
					</Row>
				))}
				{restore.data && (
					<Text variant="small" tone="muted" wrap="pretty">
						Saved as a new version and asked to go live: change request #{restore.data.request.id}.
					</Text>
				)}
				{restore.error && (
					<Banner variant="error" title="Not restored" description={restore.error.message} />
				)}
			</Stack>
		</Card>
	);
}

/** The page on the site's own landing route, framed: its preview link, through an editor's session. */
function Preview({ page, hosts }: { page: PageRow; hosts: readonly string[] }) {
	const project = useProject();
	const [host, setHost] = useState(hosts[0] ?? "");
	const [typed, setTyped] = useState("");
	const frame = useRef<HTMLIFrameElement>(null);
	const origin = host ? `https://${host}` : typed.trim();
	const open = useMutation({
		mutationFn: async () => {
			const preview = await previewPage(project.id, page.id, {
				version: page.latest,
				...(origin ? { origin } : {}),
			});
			const session = await openEditSession(project.id, { url: preview.url });
			return { preview, session };
		},
	});
	return (
		<Card title="Preview" wide>
			<Stack gap="s">
				{hosts.length > 1 && (
					<Select
						label="Site"
						size="sm"
						value={host}
						onValueChange={(next) => typeof next === "string" && setHost(next)}
						items={hosts.map((one) => ({ value: one, label: one }))}
					>
						{hosts.map((one) => (
							<Select.Option key={one} value={one}>
								{one}
							</Select.Option>
						))}
					</Select>
				)}
				{hosts.length === 0 && (
					<Input
						label="Site"
						size="sm"
						type="url"
						placeholder="https://www.example.com"
						value={typed}
						onChange={(event) => setTyped(event.target.value)}
					/>
				)}
				<Row gap="xs" alignItems="center">
					<Button
						size="sm"
						variant="secondary"
						disabled={origin === "" || open.isPending}
						loading={open.isPending}
						onClick={() => open.mutate()}
					>
						Preview version {page.latest}
					</Button>
				</Row>
				{open.error && (
					<Banner variant="error" title="Not opened" description={open.error.message} />
				)}
				{open.data && (
					<>
						<SiteFrame
							key={open.data.session.url}
							frameRef={frame}
							src={open.data.session.url}
							title={`The site's page ${page.path ?? page.slug}, version ${page.latest}`}
						/>
						<Text variant="small" tone="muted" wrap="pretty">
							Shown only to whoever has this link, until {open.data.preview.expires_at}:{" "}
							<Link href={open.data.preview.url}>open it in a tab</Link>.
						</Text>
					</>
				)}
			</Stack>
		</Card>
	);
}
