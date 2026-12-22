/**
 * What a person does to an issue from its page: resolve, suppress or reopen
 * it, and set its severity (API.md §5.22). Offered only where the host says
 * the person holds `error_tracking:write` (`mayChange`). A change the
 * project's agent policy holds for a person to approve, as it holds a
 * suppression by anyone without full access, says so and links to where it
 * is approved; nothing changes until it is.
 *
 * The issue's status and severity come from a question's answer, which the
 * API keeps for a few minutes: a change is written into every answer this
 * page and the list hold, so they show it at once.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { Row, Stack } from "@plovent/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";

import { Problem } from "../../components/form-parts.tsx";
import {
	changeIssue,
	isApprovalAsked,
	type ApprovalAsked,
	type IssueChange,
	mayChange,
} from "../../lib/api.ts";

const SEVERITIES = [
	{ value: "none", label: "No severity" },
	{ value: "low", label: "Low" },
	{ value: "medium", label: "Medium" },
	{ value: "high", label: "High" },
	{ value: "critical", label: "Critical" },
] as const;

type Severity = Exclude<IssueChange["severity"], undefined>;

type Held = { issues?: { id: string; status: string; severity?: string | null }[] };

/**
 * The change written into every answer held that lists the issue; and the
 * issue taken out of a list asked for another status than it now has, which
 * the API's own answer would keep it in for minutes: one resolved is no
 * longer among the active.
 */
function useWriteIntoAnswers(project: string, issue: string) {
	const queryClient = useQueryClient();
	return (change: IssueChange) => {
		const held = queryClient.getQueriesData<{ results?: Held }>({ queryKey: ["answer", project] });
		for (const [key, data] of held) {
			const issues = data?.results?.issues;
			if (!data?.results || !issues?.some((one) => one.id === issue)) continue;
			// The status its question asked for, where it asked for one: the key's last is the question.
			const asked = (key.at(-1) as { status?: unknown } | undefined)?.status;
			const gone =
				change.status !== undefined &&
				typeof asked === "string" &&
				asked !== "all" &&
				asked !== change.status;
			queryClient.setQueryData(key, {
				...data,
				results: {
					...data.results,
					issues: gone
						? issues.filter((one) => one.id !== issue)
						: issues.map((one) => (one.id === issue ? { ...one, ...change } : one)),
				},
			});
		}
	};
}

/** An issue's status and severity, changed from its page. */
export function IssueActions({
	project,
	issue,
	status,
	severity,
}: {
	project: string;
	issue: string;
	status: string;
	severity: string | null | undefined;
}) {
	const write = useWriteIntoAnswers(project, issue);
	const change = useMutation({
		mutationFn: (asked: IssueChange) => changeIssue(project, issue, asked),
		onSuccess: (answer, asked) => {
			if (!isApprovalAsked(answer)) write(asked);
		},
	});
	if (!mayChange("error_tracking:write")) return null;
	const asked = isApprovalAsked(change.data) ? change.data : null;
	return (
		<Stack gap="s">
			<Row gap="xs" alignItems="center" flexWrap>
				{status === "active" ? (
					<>
						<Button
							size="sm"
							variant="primary"
							loading={change.isPending && change.variables?.status === "resolved"}
							disabled={change.isPending}
							onClick={() => change.mutate({ status: "resolved" })}
						>
							Resolve
						</Button>
						<Button
							size="sm"
							variant="secondary"
							loading={change.isPending && change.variables?.status === "suppressed"}
							disabled={change.isPending}
							onClick={() => change.mutate({ status: "suppressed" })}
						>
							Suppress
						</Button>
					</>
				) : (
					<Button
						size="sm"
						variant="secondary"
						loading={change.isPending && change.variables?.status === "active"}
						disabled={change.isPending}
						onClick={() => change.mutate({ status: "active" })}
					>
						Reopen
					</Button>
				)}
				<Select
					aria-label="Severity"
					size="sm"
					value={(severity ?? "none") as (typeof SEVERITIES)[number]["value"]}
					disabled={change.isPending}
					onValueChange={(next) => {
						if (typeof next !== "string" || next === (severity ?? "none")) return;
						change.mutate({ severity: next === "none" ? null : (next as Severity) });
					}}
					items={SEVERITIES.map(({ value, label }) => ({ value, label }))}
				>
					{SEVERITIES.map(({ value, label }) => (
						<Select.Option key={value} value={value}>
							{label}
						</Select.Option>
					))}
				</Select>
			</Row>
			{asked && <Approval asked={asked} />}
			{change.error && (
				<Banner variant="error" title="Not changed" description={change.error.message} />
			)}
		</Stack>
	);
}

/** An issue resolved, or reopened, from its row in the list. */
export function QuickStatus({
	project,
	issue,
	status,
}: {
	project: string;
	issue: string;
	status: string;
}) {
	const write = useWriteIntoAnswers(project, issue);
	const change = useMutation({
		mutationFn: (asked: IssueChange) => changeIssue(project, issue, asked),
		onSuccess: (answer, asked) => {
			if (!isApprovalAsked(answer)) write(asked);
		},
	});
	if (!mayChange("error_tracking:write")) return null;
	if (isApprovalAsked(change.data)) {
		const url = change.data.request.approve_url;
		return url ? <Link href={url}>Waiting for approval</Link> : <>Waiting for approval</>;
	}
	const active = status === "active";
	return (
		<Stack gap="2xs" alignItems="end">
			<Button
				size="sm"
				variant="ghost"
				loading={change.isPending}
				onClick={() => change.mutate({ status: active ? "resolved" : "active" })}
			>
				{active ? "Resolve" : "Reopen"}
			</Button>
			{change.error && <Problem>Not changed: {change.error.message}</Problem>}
		</Stack>
	);
}

/** A change waiting for a person to approve it, and where they do. */
export function Approval({ asked }: { asked: ApprovalAsked }) {
	const url = asked.request.approve_url;
	return (
		<Banner
			title="Waiting for approval"
			description={
				<>
					This project asks someone with full access to approve this change first. Nothing changes
					until they do.
					{url && (
						<>
							{" "}
							<Link href={url}>Open the request</Link>
						</>
					)}
				</>
			}
		/>
	);
}
