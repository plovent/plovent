/**
 * A new deployment's first steps, above its overview until they're done:
 * a way back in (a passkey or a password, and recovery codes), an agent
 * connected, a first event. Each ticks itself when it happens, asked again
 * every few seconds while it waits; none is ticked by hand. Steps the host can't see aren't listed: a way in and an agent
 * only where the deployment's auth Worker signs people in.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { ClipboardText } from "@cloudflare/kumo/components/clipboard-text";
import { Link } from "@cloudflare/kumo/components/link";
import { Loader } from "@cloudflare/kumo/components/loader";
import { CheckCircleIcon, CircleIcon, XIcon } from "@phosphor-icons/react";
import { Box, Row, Stack, Text } from "@plovent/ui";
import { useQuery } from "@tanstack/react-query";
import { type ReactNode, useState } from "react";

import { Card } from "../../components/cards.tsx";
import { ACCOUNT, DEPLOYMENT } from "../../lib/api.ts";
import { agents, everSent, today, waysIn } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";

/** How often a step that waits on something elsewhere asks again. */
const POLL_MS = 5_000;

const HIDDEN = "plovent.first-steps-hidden";

const MCP = `${DEPLOYMENT}/v0/mcp`;

/** Whether the project has had its first event: ever, or today as ingest counts it live. */
export function useFirstEvent(project: string) {
	const ever = useQuery(everSent(project));
	const done = ever.data === true;
	const counted = useQuery({
		...today(project),
		enabled: ever.data === false,
		refetchInterval: (query) => (query.state.data ? false : POLL_MS),
	});
	return done || (counted.data ?? 0) > 0 ? true : ever.data === undefined ? undefined : false;
}

function useHidden() {
	const [hidden, setHidden] = useState(() => {
		try {
			return localStorage.getItem(HIDDEN) === "1";
		} catch {
			return false;
		}
	});
	const hide = () => {
		setHidden(true);
		try {
			localStorage.setItem(HIDDEN, "1");
		} catch {
			// Storage refused: hidden until the page is loaded again.
		}
	};
	return [hidden, hide] as const;
}

interface Step {
	id: string;
	title: string;
	done: boolean;
	body: ReactNode;
}

export function FirstSteps() {
	const project = useProject();
	const event = useFirstEvent(project.id);
	const noWayIn = useQuery({ ...waysIn(), enabled: Boolean(ACCOUNT) });
	const connected = useQuery({
		...agents(),
		enabled: Boolean(ACCOUNT),
		refetchInterval: (query) => (query.state.data ? false : POLL_MS),
	});
	const [hidden, hide] = useHidden();

	const steps: Step[] = [];
	if (ACCOUNT && noWayIn.data !== undefined) {
		steps.push({
			id: "way-in",
			title: "Keep a way in",
			done: !noWayIn.data,
			body: (
				<>
					<Text as="p">
						The link you signed in with works once. Add a passkey or a password to come back, and
						make recovery codes for when you lose it.
					</Text>
					<Row>
						<Button size="sm" variant="primary" onClick={() => location.assign(ACCOUNT as string)}>
							Set up
						</Button>
					</Row>
				</>
			),
		});
	}
	if (ACCOUNT && connected.data !== undefined && connected.data !== null) {
		steps.push({
			id: "agent",
			title: "Connect your agent",
			done: connected.data > 0,
			body: (
				<>
					<Text as="p">
						Your deployment is an MCP server. Connected, your agent asks it questions and runs flags
						and experiments within your limits. In Claude Code:
					</Text>
					<ClipboardText text={`claude mcp add --transport http plovent ${MCP}`} />
					<Text as="p">
						Any other client takes the URL, <code>{MCP}</code>, and signs you in here.{" "}
						<Link href="https://plovent.com/docs/agents" target="_blank" rel="noreferrer">
							More on agents
						</Link>
					</Text>
					<Waiting>Waiting for your agent to sign in</Waiting>
				</>
			),
		});
	}
	if (event !== undefined) {
		steps.push({
			id: "event",
			title: "Send your first event",
			done: event,
			body: (
				<>
					<Text as="p">Ask your agent:</Text>
					<ClipboardText
						text={`Install Plovent on this site, as https://plovent.com/llms.txt and its installing-plovent skill say. Deployment: ${DEPLOYMENT}. Project token: ${project.token}.`}
					/>
					<Text as="p">
						Or by hand: the{" "}
						<Link href="https://plovent.com/docs/install" target="_blank" rel="noreferrer">
							install guide
						</Link>
						, with this deployment and the project token <code>{project.token}</code>.
					</Text>
					<Waiting>Waiting for the first event</Waiting>
				</>
			),
		});
	}

	const left = steps.filter((step) => !step.done);
	if (steps.length === 0 || left.length === 0) return null;
	// Once there's a way in and data, what's left can wait for the person.
	const hideable = left.every((step) => step.id === "agent");
	if (hidden && hideable) return null;
	const current = left[0]?.id;

	return (
		<Card
			title="First steps"
			wide
			aside={
				<Row gap="xs" alignItems="center">
					<Text variant="small" tone="muted" tabular>
						{steps.length - left.length} of {steps.length}
					</Text>
					{hideable && (
						<Button
							size="sm"
							variant="ghost"
							shape="square"
							icon={<XIcon />}
							aria-label="Hide first steps"
							onClick={hide}
						/>
					)}
				</Row>
			}
		>
			<Stack as="ol" gap="m">
				{steps.map((step) => (
					<Row as="li" key={step.id} gap="s" alignItems="start">
						<Box display="flex" tone={step.done ? "good" : "muted"}>
							{step.done ? <CheckCircleIcon weight="fill" size={20} /> : <CircleIcon size={20} />}
						</Box>
						<Stack gap="xs" minWidth="0">
							<Text weight="medium" tone={step.done ? "muted" : "strong"}>
								{step.title}
							</Text>
							{step.id === current && (
								<Stack gap="s" maxWidth="measure">
									<Text variant="small">
										<Stack gap="s">{step.body}</Stack>
									</Text>
								</Stack>
							)}
						</Stack>
					</Row>
				))}
			</Stack>
		</Card>
	);
}

/** What a step is waiting on, while it waits. */
function Waiting({ children }: { children: ReactNode }) {
	return (
		<Row gap="xs" alignItems="center" tone="muted">
			<Loader size="sm" />
			{children}
		</Row>
	);
}
