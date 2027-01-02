import { Stack, Row, Text } from "@plovent/ui";
import { SubmitOnEnter, Breaks } from "../../components/bits.tsx";
import { Problem } from "../../components/form-parts.tsx";
import { Select } from "@cloudflare/kumo/components/select";
import { Button } from "@cloudflare/kumo/components/button";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { ArrowRightIcon, PlusIcon } from "@phosphor-icons/react";
import {
	useMutation,
	useQuery,
	useSuspenseInfiniteQuery,
	useSuspenseQuery,
} from "@tanstack/react-query";
import { useState } from "react";
import { AppLink } from "../../components/app-link.tsx";
import { Card } from "../../components/cards.tsx";
import { PageBody, PageHeader } from "../../components/shell.tsx";
import { Asked, Placeholder } from "../../components/states.tsx";
import {
	ApiError,
	createProductRecord,
	listInsights,
	mayChange,
	pauseExport,
	productLists,
	readNotebook,
	runEndpoint,
	type ProductName,
	type ProductRow,
} from "../../lib/api.ts";
import { discovery } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { catalog, productNames, summary } from "./catalog.ts";

const groups = [
	["Feedback", ["surveys", "early_access_features"]],
	["AI", ["ai_observability", "prompts", "evaluations"]],
	["Data", ["revenue_analytics", "warehouse", "data_modeling", "endpoints", "batch_exports"]],
	["Collaboration", ["notebooks", "subscriptions"]],
] as const;
export function Products() {
	const { data } = useSuspenseQuery(discovery());
	return (
		<>
			<PageHeader title="Products" description="Tools enabled for this deployment." />
			<PageBody>
				{groups.map(([label, items]) => {
					const available = items.filter((k) => data.features[k]);
					return (
						available.length > 0 && (
							<Card key={label} title={label}>
								{available.map((k) => (
									<AppLink key={k} href={"/products/" + k}>
										<Row justifyContent="between" alignItems="center" gap="m" paddingY="m">
											<Stack gap="xs">
												<Text weight="semibold">{catalog[k][0]}</Text>
												<Text variant="small" tone="muted">
													{catalog[k][1]}
												</Text>
											</Stack>
											<ArrowRightIcon className="shrink-0" aria-hidden />
										</Row>
									</AppLink>
								))}
							</Card>
						)
					);
				})}
			</PageBody>
		</>
	);
}

export function ProductPage({ product }: { product: string }) {
	const { data } = useSuspenseQuery(discovery());
	const selected = productNames.find((k) => product === k && data.features[k]);
	const project = useProject().id;
	if (!selected)
		return <PageHeader title="Product unavailable" up={{ href: "/products", label: "Products" }} />;
	return (
		<Asked fallback={<Placeholder height="list" />}>
			<Collection project={project} product={selected} />
		</Asked>
	);
}

const editors = {
	surveys: ["survey:write", "Draft survey", "Question", "How was your visit?"],
	early_access_features: [
		"early_access_feature:write",
		"Add concept",
		"Description",
		"What would this feature do?",
	],
	notebooks: ["notebook:write", "Save notebook", "Markdown", "Write a note…"],
	prompts: [
		"llm_prompt:write",
		"Publish prompt",
		"Prompt",
		"Write the prompt your app will fetch…",
	],
	evaluations: ["evaluation:write", "Save disabled evaluation", "Hog expression", "return true"],
	endpoints: [
		"endpoint:write",
		"Create endpoint",
		"SQL · last 7 days",
		"SELECT event FROM events LIMIT 10",
	],
	data_modeling: [
		"warehouse_view:write",
		"Save view",
		"SQL · last 7 days",
		"SELECT event FROM events LIMIT 10",
	],
	subscriptions: ["subscription:write", "Schedule daily delivery", "Insight", ""],
} as const;
type Editable = keyof typeof editors;
function editable(k: ProductName): k is Editable {
	return Object.hasOwn(editors, k);
}
function payload(product: Editable, name: string, text: string, start: string) {
	switch (product) {
		case "surveys":
			return { name, type: "popover", questions: [{ type: "open", question: text }] };
		case "early_access_features":
			return { name, stage: "concept", description: text };
		case "notebooks":
			return { title: name, markdown: text };
		case "prompts":
			return { name, prompt: text };
		case "evaluations":
			return {
				name,
				evaluation_type: "hog",
				evaluation_config: { source: text },
				output_type: "boolean",
			};
		case "subscriptions":
			return {
				insight: text,
				frequency: "daily",
				interval: 1,
				start_date: new Date(start).toISOString(),
				send_test_now: false,
			};
		default:
			return { name, query: { kind: "sql", query: text, window: { from: "-7d" } } };
	}
}
function Editor({
	product,
	project,
	close,
	saved,
}: {
	product: Editable;
	project: string;
	close: () => void;
	saved: () => void;
}) {
	const [name, setName] = useState("");
	const [text, setText] = useState("");
	const [start, setStart] = useState("");
	const [, label, field, placeholder] = editors[product];
	const schedule = product === "subscriptions";
	const insights = useQuery({
		queryKey: ["products", project, "insights"],
		queryFn: ({ signal }) => listInsights(project, "", signal),
		enabled: schedule,
	});
	const save = useMutation({
		mutationFn: () => {
			if (schedule && !(Date.parse(start) > Date.now() + 900000))
				throw new Error("Choose a delivery time more than 15 minutes from now.");
			return createProductRecord[product](project, payload(product, name.trim(), text, start));
		},
		onSuccess: saved,
	});
	return (
		<Card title={label} wide>
			<SubmitOnEnter
				onSubmit={() => {
					if (!save.isPending && text.trim() && (schedule ? start : name.trim())) save.mutate();
				}}
			>
				<Stack gap="m">
					{schedule ? (
						<>
							<Select
								label="Saved insight"
								value={text}
								placeholder="Choose an insight"
								onValueChange={(value) => {
									if (typeof value === "string") setText(value);
								}}
								items={
									insights.data?.map((i) => ({
										value: i.short_id,
										label: i.name || i.derived_name || i.short_id,
									})) ?? []
								}
							>
								{insights.data?.map((i) => (
									<Select.Option key={i.short_id} value={i.short_id}>
										{i.name || i.derived_name || i.short_id}
									</Select.Option>
								))}
							</Select>
							{insights.error && <Problem>{insights.error.message}</Problem>}
							<Input
								label="First delivery (local time)"
								type="datetime-local"
								description="Choose a time at least 15 minutes from now."
								value={start}
								onChange={(e) => setStart(e.target.value)}
								required
							/>
						</>
					) : (
						<>
							<Input label="Name" required value={name} onChange={(e) => setName(e.target.value)} />
							<InputArea
								label={field}
								rows={5}
								placeholder={placeholder}
								value={text}
								onValueChange={setText}
							/>
						</>
					)}
					{save.error && <Problem>{save.error.message}</Problem>}
					<Row gap="s">
						<Button
							variant="primary"
							type="submit"
							loading={save.isPending}
							disabled={!text.trim() || (schedule ? !start : !name.trim())}
						>
							{label}
						</Button>
						<Button type="button" onClick={close} disabled={save.isPending}>
							Cancel
						</Button>
					</Row>
				</Stack>
			</SubmitOnEnter>
		</Card>
	);
}

function Collection({ product, project }: { product: ProductName; project: string }) {
	const [title, description, field] = catalog[product];
	const [creating, setCreating] = useState(false);
	const [search, setSearch] = useState("");
	const [notice, setNotice] = useState("");
	const query = useSuspenseInfiniteQuery({
		initialPageParam: 0 as string | number,
		queryKey: ["products", project, product],
		queryFn: async ({ signal, pageParam }) => {
			let answer;
			try {
				answer = await productLists[product](project, signal, pageParam);
			} catch (error) {
				if (
					product === "revenue_analytics" &&
					error instanceof ApiError &&
					error.body?.code === "invalid_sql" &&
					error.message.includes("needs the exchange rates")
				)
					return { rows: [], next: undefined, waiting: true };
				throw error;
			}
			const rows = (answer as Record<string, unknown>)[field];
			if (!Array.isArray(rows)) throw new Error("Missing " + title + " results");
			return {
				rows: rows as ProductRow[],
				waiting: false,
				next:
					"next_cursor" in answer && answer.next_cursor
						? answer.next_cursor
						: "has_more" in answer &&
							  answer.has_more &&
							  rows.length &&
							  typeof pageParam === "number"
							? pageParam + rows.length
							: undefined,
			};
		},
		getNextPageParam: (last) => last.next,
	});
	const loaded = query.data.pages.flatMap((page) => page.rows);
	const rows = loaded.filter((row) =>
		summary(product, row).join(" ").toLowerCase().includes(search.toLowerCase()),
	);
	const refresh = () => {
		void query.refetch();
	};
	const editor = editable(product) && mayChange(editors[product][0]) ? product : null;
	return (
		<>
			<PageHeader
				title={title}
				description={description}
				up={{ href: "/products", label: "Products" }}
			>
				{editor && !creating && (
					<Button
						variant="primary"
						onClick={() => {
							setNotice("");
							setCreating(true);
						}}
					>
						<PlusIcon />
						New
					</Button>
				)}
			</PageHeader>
			<PageBody>
				{creating && editor && (
					<Editor
						product={editor}
						project={project}
						close={() => setCreating(false)}
						saved={() => {
							setCreating(false);
							setSearch("");
							setNotice("Saved");
							refresh();
						}}
					/>
				)}
				<Card
					wide
					title={title}
					stale={query.isFetching}
					aside={
						<Button variant="ghost" size="sm" onClick={refresh}>
							Refresh
						</Button>
					}
				>
					{notice && <output>{notice}</output>}
					{query.error && <Problem>{query.error.message}</Problem>}
					{loaded.length > 0 && (
						<Input
							aria-label="Filter records"
							placeholder="Filter loaded records"
							value={search}
							onChange={(e) => setSearch(e.target.value)}
						/>
					)}
					{rows.length === 0 && (
						<output>
							{query.data.pages[0]?.waiting
								? "Waiting for exchange rates. Refresh after the next hourly update."
								: search
									? "No matching records."
									: "No records yet."}
						</output>
					)}
					{rows.map((row) => (
						<RecordLine
							key={String(row.id ?? row.name ?? row.amount)}
							product={product}
							project={project}
							row={row}
							refresh={refresh}
						/>
					))}
					{query.hasNextPage && (
						<Button disabled={query.isFetching} onClick={() => void query.fetchNextPage()}>
							Load more
						</Button>
					)}
				</Card>
			</PageBody>
		</>
	);
}

function RecordLine({
	product,
	project,
	row,
	refresh,
}: {
	product: ProductName;
	project: string;
	row: ProductRow;
	refresh: () => void;
}) {
	const [title, status] = summary(product, row);
	const action = useMutation({
		mutationFn: async () => {
			if (product === "notebooks")
				return (await readNotebook(project, String(row.short_id))).markdown;
			if (product === "endpoints")
				return JSON.stringify(
					(await runEndpoint(project, String(row.name))).answer.results,
					null,
					2,
				);
			await pauseExport(project, String(row.id));
			refresh();
			return "Paused";
		},
	});
	const label =
		product === "notebooks"
			? "Read"
			: product === "endpoints"
				? "Run"
				: product === "batch_exports" && !row.paused && mayChange("batch_export:write")
					? "Pause"
					: null;
	return (
		<Stack as="article" gap="s" paddingY="m">
			<Row justifyContent="between" gap="s" alignItems="center">
				<Stack>
					<Breaks>
						<Text weight="semibold">{title}</Text>
					</Breaks>
					<Text variant="small" tone="muted">
						{status}
					</Text>
				</Stack>
				{label && (
					<Button size="sm" loading={action.isPending} onClick={() => action.mutate()}>
						{label}
					</Button>
				)}
			</Row>
			{action.error && <Problem>{action.error.message}</Problem>}
			{action.data && (
				<pre className="mt-2 max-h-80 overflow-auto whitespace-pre-wrap break-words">
					{action.data}
				</pre>
			)}
			{product !== "revenue_analytics" && (
				<details className="mt-1">
					<summary className="cursor-pointer">Details</summary>
					<pre className="max-h-80 overflow-auto whitespace-pre-wrap break-words">
						{JSON.stringify(row, null, 2)}
					</pre>
				</details>
			)}
		</Stack>
	);
}
