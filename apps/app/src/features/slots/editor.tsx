/**
 * The props editor (API.md §5.67): the site's
 * own page in a frame of this one, its slots outlined, and beside it a form
 * of the slot picked. A form, not a canvas: only a slot's props change, and
 * only as a draft.
 *
 * The frame is opened with an editor's session, minted for the person by
 * the API and made fresh each time the frame loads: the site's Worker shows
 * the slot's variant named, lets this origin alone frame the page, and runs
 * the script that outlines its slots. The page knows nothing of the person
 * but which slot they clicked; every write is made here, on this origin, as
 * them. Saving makes the props a variant of the slot's draft, its checks
 * run, and reloads the frame with that variant shown: the site's own
 * components with the new props, never a stand-in. Submitting asks a person
 * to launch the draft. What the props cannot say is asked of the agent.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Checkbox } from "@cloudflare/kumo/components/checkbox";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { getRouteApi } from "@tanstack/react-router";
import { useEffect, useRef, useState } from "react";
import * as v from "valibot";

import { Card } from "../../components/cards.tsx";
import { Problem } from "../../components/form-parts.tsx";
import { EditorColumns, Grow, SiteFrame } from "../../components/site-frame.tsx";
import { PageHeader } from "../../components/shell.tsx";
import { Asked, Placeholder } from "../../components/states.tsx";
import {
	askSlotAgent,
	openEditSession,
	saveSlotDraft,
	type SlotFormAnswer,
	submitSlotDraft,
} from "../../lib/api.ts";
import { slotForm } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { type FrameSlot, frameMessage, highlight, pageUrlOf } from "./frame.ts";
import { SlotFormFields } from "./slot-form.tsx";
import { ChecksBadge } from "./slots.tsx";
import { problemsOf, propsOf, type Values, valuesOf } from "./values.ts";

export const SlotEditorSearch = v.object({
	page: v.fallback(v.optional(v.pipe(v.string(), v.maxLength(2000))), undefined),
	slot: v.fallback(
		v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/u))),
		undefined,
	),
	variant: v.fallback(v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,64}$/u))), undefined),
});

const route = getRouteApi("/slots/edit");

const UP = { href: "/slots", label: "Slots" };

/** A new variant, not yet saved: the select's own value for it. */
const NEW = "__new";

export function SlotEditor() {
	const search = route.useSearch();
	const navigate = route.useNavigate();
	const project = useProject();
	const page = search.page ? pageUrlOf(search.page) : null;
	const [address, setAddress] = useState(search.page ?? "");
	const [reloads, setReloads] = useState(0);
	const [frameSlots, setFrameSlots] = useState<FrameSlot[] | null>(null);
	const [ready, setReady] = useState(false);
	const frame = useRef<HTMLIFrameElement>(null);
	const set = (next: Partial<v.InferOutput<typeof SlotEditorSearch>>) =>
		void navigate({ search: (previous) => ({ ...previous, ...next }) });
	const openAddress = () => {
		const url = pageUrlOf(address);
		if (url) set({ page: url.href, variant: undefined });
	};

	// A session for each load of the frame: the page, the slot and the variant shown.
	const session = useMutation({
		mutationFn: () =>
			openEditSession(project.id, {
				url: (page as URL).href,
				...(search.slot ? { slot: search.slot } : {}),
				...(search.slot && search.variant ? { variant: search.variant } : {}),
			}),
		onMutate: () => {
			setReady(false);
			setFrameSlots(null);
		},
	});
	const opened = page?.href ?? null;
	useEffect(() => {
		// oxlint-disable-next-line react/exhaustive-effect-dependencies -- the signals below ask for a session, not the mutation's own identity
		if (opened) session.mutate();
		// Made again when the page, the slot, the variant or a reload asks for it.
		// oxlint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-effect-dependencies
	}, [opened, search.slot, search.variant, reloads]);

	const siteOrigin = page?.origin ?? "";
	useEffect(() => {
		const heard = (event: MessageEvent) => {
			const message = frameMessage(event, frame.current?.contentWindow, siteOrigin);
			if (!message) return;
			if (message.type === "ready") setReady(true);
			else if (message.type === "slots") setFrameSlots(message.slots);
			else if (message.slot !== search.slot) set({ slot: message.slot, variant: undefined });
		};
		window.addEventListener("message", heard);
		return () => window.removeEventListener("message", heard);
		// oxlint-disable-next-line react-hooks/exhaustive-deps, react/exhaustive-effect-dependencies
	}, [siteOrigin, search.slot]);
	useEffect(() => {
		if (ready && search.slot) highlight(frame.current?.contentWindow, siteOrigin, search.slot);
	}, [ready, search.slot, siteOrigin]);

	return (
		<>
			<PageHeader
				title="Edit slots"
				up={UP}
				description="Pick a slot on the page, change its props, and save a draft. Nothing changes for visitors until a person approves it."
			/>
			<EditorColumns>
				<Card title="Page" wide>
					<Stack gap="s">
						<Row gap="xs" flexWrap alignItems="end">
							<Grow>
								<Input
									label="Page"
									size="sm"
									type="url"
									placeholder="https://www.example.com/pricing"
									value={address}
									error={
										address !== "" && !pageUrlOf(address)
											? "A whole https:// address (http:// on localhost)"
											: undefined
									}
									onChange={(event) => setAddress(event.target.value)}
									onKeyDown={(event) => {
										if (event.key === "Enter") openAddress();
									}}
								/>
							</Grow>
							<Button size="sm" variant="secondary" onClick={openAddress}>
								Open
							</Button>
							{page && (
								<Button size="sm" variant="ghost" onClick={() => setReloads((n) => n + 1)}>
									Reload
								</Button>
							)}
						</Row>
						{session.error && (
							<Banner variant="error" title="Not opened" description={session.error.message} />
						)}
						{page && session.data ? (
							<SiteFrame
								key={session.data.url}
								frameRef={frame}
								src={session.data.url}
								title={`The site's page ${page.pathname}`}
							/>
						) : (
							<Text tone="muted">
								{page ? "Opening the page…" : "Open one of the site's pages to edit its slots."}
							</Text>
						)}
						{page && session.data && frameSlots === null && !ready && (
							<Text variant="small" tone="muted" wrap="pretty">
								If the page shows no outlines, the site's Worker may not run the newest
								@plovent/worker, or its browser may keep no cookie for a framed page: the form still
								works, by the slots the catalogue maps to this page.
							</Text>
						)}
						<Text variant="small" tone="muted" wrap="pretty">
							A page the site built ahead of time shows a new draft's control until it is built
							again: the draft's checks render it, and its screenshots show it.
						</Text>
					</Stack>
				</Card>
				<Card title={search.slot ? `Slot ${search.slot}` : "Slots"} wide>
					<Stack gap="m">
						{frameSlots && frameSlots.length > 0 && (
							<Row gap="xs" flexWrap>
								{[...new Set(frameSlots.map((one) => one.slot))].map((slot) => (
									<Button
										key={slot}
										size="sm"
										variant={slot === search.slot ? "primary" : "secondary"}
										aria-pressed={slot === search.slot}
										onClick={() => set({ slot, variant: undefined })}
									>
										{slot}
									</Button>
								))}
							</Row>
						)}
						{frameSlots && frameSlots.length === 0 && (
							<Text variant="small" tone="muted">
								This page has no slots.
							</Text>
						)}
						{search.slot ? (
							<Asked fallback={<Placeholder height="list" />}>
								<SlotPanel
									key={`${search.slot}:${search.variant ?? ""}`}
									slot={search.slot}
									variant={search.variant}
									page={page?.href}
									onVariant={(variant) => set({ variant })}
									onSaved={(variant) => {
										if (variant === search.variant) setReloads((n) => n + 1);
										else set({ variant });
									}}
								/>
							</Asked>
						) : (
							<Text tone="muted">Click a slot's outline on the page, or one above.</Text>
						)}
					</Stack>
				</Card>
			</EditorColumns>
		</>
	);
}

/** One slot: its variants, its form, saving, submitting and asking the agent. */
function SlotPanel({
	slot,
	variant,
	page,
	onVariant,
	onSaved,
}: {
	slot: string;
	variant: string | undefined;
	page: string | undefined;
	onVariant: (variant: string | undefined) => void;
	onSaved: (variant: string) => void;
}) {
	const project = useProject();
	const queryClient = useQueryClient();
	const { data: form } = useSuspenseQuery({
		...slotForm(project.id, slot),
		// Read again while a variant's checks are rendering.
		refetchInterval: (query) =>
			query.state.data?.experiment?.variants.some((one) => one.checks?.status === "pending")
				? 5_000
				: false,
	});
	const experiment = form.experiment;
	const variants = experiment?.variants ?? [];
	const shown = variants.find((one) => one.key === variant);
	const control = shown?.control === true || (variant === undefined && experiment !== null);
	const editing = variant === undefined || control ? null : (shown ?? null);
	const [values, setValues] = useState<Values>(() => valuesOf(form.fields, editing?.props ?? null));
	const [note, setNote] = useState("");
	const problems = problemsOf(form.fields, values);
	const draft = experiment === null || experiment.status === "draft";
	const refresh = () => queryClient.invalidateQueries({ queryKey: ["slots", project.id] });

	const save = useMutation({
		mutationFn: () =>
			saveSlotDraft(project.id, slot, {
				props: propsOf(form.fields, values),
				...(editing ? { variant: editing.key } : {}),
				...(page?.startsWith("https://") ? { page } : {}),
				...(note.trim() ? { note: note.trim() } : {}),
			}),
		onSuccess: async (saved) => {
			await refresh();
			onSaved(saved.variant);
		},
	});

	return (
		<Stack gap="m">
			{!form.editor && (
				<Banner
					variant="alert"
					title="The page can't be framed here"
					description="This deployment opens no editor sessions: it needs the auth Worker's address and the preview key. The form still saves drafts."
				/>
			)}
			{experiment && !draft && (
				<Banner
					variant="alert"
					title={`This slot is in a ${experiment.status} test`}
					description="Its props change only as a draft, never while visitors are being shown it. Ask the agent below, or have the test ended first."
				/>
			)}
			<Select
				label="Variant"
				size="sm"
				value={variant ?? (experiment ? "control" : NEW)}
				onValueChange={(next) => {
					if (typeof next !== "string") return;
					onVariant(next === NEW ? undefined : next);
				}}
				items={[
					...variants.map((one) => ({
						value: one.key,
						label: one.control ? "Control (the site's own)" : one.key,
					})),
					{ value: NEW, label: "New variant" },
				]}
			>
				{variants.map((one) => (
					<Select.Option key={one.key} value={one.key}>
						{one.control ? "Control (the site's own)" : one.key}
					</Select.Option>
				))}
				<Select.Option value={NEW}>New variant</Select.Option>
			</Select>
			{shown && <ChecksBadge variant={shown} />}
			{control ? (
				<Text variant="small" tone="muted" wrap="pretty">
					The control is the site's own code: its props aren't stored here. Pick "New variant" to
					write one.
				</Text>
			) : (
				<>
					<SlotFormFields
						fields={form.fields}
						values={values}
						onChange={setValues}
						project={project.id}
					/>
					<InputArea
						label="What the change is for"
						size="sm"
						rows={2}
						maxLength={2000}
						value={note}
						description="Kept as the draft's rationale, for whoever approves it"
						onValueChange={setNote}
					/>
					<Row gap="xs" alignItems="center" flexWrap>
						<Button
							size="sm"
							variant="primary"
							disabled={!draft || problems.size > 0 || save.isPending}
							loading={save.isPending}
							onClick={() => save.mutate()}
						>
							{editing ? `Save ${editing.key}` : "Save as a new variant"}
						</Button>
						{problems.size > 0 && <Problem>Fix the fields marked first</Problem>}
					</Row>
					{save.error && (
						<Banner variant="error" title="Not saved" description={save.error.message} />
					)}
				</>
			)}
			{experiment && draft && <Submit slot={slot} form={form} onDone={refresh} />}
			<AskAgent
				slot={slot}
				page={page}
				variant={editing?.key}
				values={propsOf(form.fields, values)}
			/>
		</Stack>
	);
}

/** The draft asked of a person to launch: a change request, whoever asks. */
function Submit({
	slot,
	form,
	onDone,
}: {
	slot: string;
	form: SlotFormAnswer;
	onDone: () => Promise<unknown>;
}) {
	const project = useProject();
	const [note, setNote] = useState("");
	const [unseen, setUnseen] = useState(false);
	const variants = form.experiment?.variants.filter((one) => !one.control) ?? [];
	const unrendered = variants.some(
		(one) => one.checks?.status === "warn" || one.checks?.status === "pending",
	);
	const failed = variants.some((one) => one.checks?.status === "fail");
	const submit = useMutation({
		mutationFn: () =>
			submitSlotDraft(project.id, slot, {
				...(note.trim() ? { note: note.trim() } : {}),
				...(unseen ? { acknowledge_unrendered: true } : {}),
			}),
		onSuccess: () => onDone(),
	});
	const waiting = form.experiment?.requests ?? [];
	return (
		<Stack gap="s">
			<Text weight="semibold">Ask to launch</Text>
			{waiting.length > 0 && (
				<Text variant="small" wrap="pretty">
					Waiting for approval:{" "}
					{waiting.map((one) => (
						<Link key={one.id} href={`/approvals/${one.id}`}>
							#{one.id}{" "}
						</Link>
					))}
				</Text>
			)}
			{variants.length === 0 ? (
				<Text variant="small" tone="muted">
					Save a variant first.
				</Text>
			) : (
				<>
					<Input
						label="Note for whoever approves it"
						size="sm"
						maxLength={2000}
						value={note}
						onChange={(event) => setNote(event.target.value)}
					/>
					{unrendered && (
						<Checkbox
							label="Launch once approved, though a variant's page was not rendered against the control"
							checked={unseen}
							onCheckedChange={(checked) => setUnseen(checked)}
						/>
					)}
					<Row gap="xs" alignItems="center">
						<Button
							size="sm"
							variant="secondary"
							disabled={failed || submit.isPending}
							loading={submit.isPending}
							onClick={() => submit.mutate()}
						>
							Submit for approval
						</Button>
						{failed && <Problem>A variant's checks failed: change it first</Problem>}
					</Row>
				</>
			)}
			{submit.data && (
				<Banner
					variant="default"
					title={`Change request #${submit.data.request.id} made`}
					description="A person who decides change requests launches it by approving it. Nothing changes for visitors until then."
				/>
			)}
			{submit.error && (
				<Banner variant="error" title="Not submitted" description={submit.error.message} />
			)}
		</Stack>
	);
}

/** A request to the developer's agent: what the props cannot say. */
function AskAgent({
	slot,
	page,
	variant,
	values,
}: {
	slot: string;
	page: string | undefined;
	variant: string | undefined;
	values: Values;
}) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [note, setNote] = useState("");
	const ask = useMutation({
		mutationFn: () =>
			askSlotAgent(project.id, {
				slot,
				note: note.trim(),
				...(page?.startsWith("https://") ? { page } : {}),
				...(variant ? { variant } : {}),
				props: values,
			}),
		onSuccess: async () => {
			setNote("");
			await queryClient.invalidateQueries({ queryKey: ["slots", project.id, "requests"] });
		},
	});
	return (
		<Stack gap="s">
			<Text weight="semibold">Ask the agent</Text>
			<InputArea
				label="What should change that the form can't do?"
				size="sm"
				rows={3}
				maxLength={2000}
				value={note}
				description="A new layout, a prop the slot lacks, a different component: it ends in a pull request for the developer"
				onValueChange={setNote}
			/>
			<Row gap="xs" alignItems="center">
				<Button
					size="sm"
					variant="secondary"
					disabled={note.trim() === "" || ask.isPending}
					loading={ask.isPending}
					onClick={() => ask.mutate()}
				>
					Send to the agent
				</Button>
			</Row>
			{ask.data && (
				<Text variant="small" tone="muted" wrap="pretty">
					Asked. It waits on the Slots page until an agent session claims it.
				</Text>
			)}
			{ask.error && <Banner variant="error" title="Not asked" description={ask.error.message} />}
		</Stack>
	);
}
