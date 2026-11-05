/**
 * The project's proxy secrets (API.md §8): what a site's own proxy proves
 * itself with as it passes its visitors' addresses on with capture. Listed,
 * issued with a label and shown once, and revoked, for a person whose
 * account may manage tokens and the project's settings; anyone else is told
 * how to issue one with the API. Each never expires, so it goes only when
 * revoked here or by the API.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { ClipboardText } from "@cloudflare/kumo/components/clipboard-text";
import { Input } from "@cloudflare/kumo/components/input";
import { Table } from "@cloudflare/kumo/components/table";
import { PlusIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";
import { useState } from "react";

import { Nothing } from "../../components/states.tsx";
import {
	DEPLOYMENT,
	type IssuedProxySecret,
	issueProxySecret,
	type ProxySecret,
	revokeProxySecret,
} from "../../lib/api.ts";
import { formatAgo, formatMoment } from "../../lib/format.ts";
import { proxySecrets } from "../../lib/queries.ts";

/** A label, at most: the API's. */
const LABEL_MAX = 40;

export function ProxySecrets({ project }: { project: string }) {
	const { data } = useSuspenseQuery(proxySecrets(project));
	return data === null ? <ByApi /> : <Manage project={project} secrets={data} />;
}

/** Where the person may not manage them here: how to with the API. */
function ByApi() {
	return (
		<Stack gap="s">
			<Text variant="small" tone="muted">
				Issuing one takes an account that may manage tokens and the project's settings,{" "}
				<code>token:write</code> and <code>project:write</code>, which yours doesn't hold. Ask
				whoever runs this deployment, or issue one with a token that holds both:
			</Text>
			<ClipboardText
				text={`curl ${DEPLOYMENT}/v0/tokens -H "authorization: Bearer $PLOVENT_TOKEN" --json '{ "label": "shop: Vercel", "scopes": ["capture:proxy"] }'`}
			/>
		</Stack>
	);
}

function Manage({ project, secrets }: { project: string; secrets: ProxySecret[] }) {
	const queryClient = useQueryClient();
	const [label, setLabel] = useState("");
	const [issued, setIssued] = useState<IssuedProxySecret | null>(null);
	const issue = useMutation({
		mutationFn: (named: string) => issueProxySecret(project, named),
		onSuccess: async (secret) => {
			setIssued(secret);
			setLabel("");
			await queryClient.invalidateQueries({ queryKey: proxySecrets(project).queryKey });
		},
	});
	const submit = () => {
		const named = label.trim();
		if (named && !issue.isPending) issue.mutate(named);
	};

	return (
		<Stack gap="l">
			{issued ? (
				<Stack gap="s" aria-live="polite">
					<Text weight="medium">{issued.label}</Text>
					<Text variant="small" tone="muted">
						Shown once. Put it in the proxy's server-side environment as{" "}
						<code>PLOVENT_PROXY_SECRET</code>, never in a page. It never expires: revoke it here
						when the proxy goes.
					</Text>
					<ClipboardText text={issued.token} />
					<Row>
						<Button size="sm" variant="secondary" onClick={() => setIssued(null)}>
							Done
						</Button>
					</Row>
				</Stack>
			) : (
				<Row gap="s" alignItems="end" flexWrap>
					<Input
						label="Label"
						description="The proxy it's for, so a leaked one is the one revoked"
						placeholder="shop: Vercel"
						size="sm"
						maxLength={LABEL_MAX}
						value={label}
						onChange={(event) => setLabel(event.target.value)}
						onKeyDown={(event) => {
							if (event.key === "Enter") submit();
						}}
						error={issue.error?.message}
					/>
					<Button
						size="sm"
						variant="primary"
						icon={<PlusIcon />}
						loading={issue.isPending}
						disabled={!label.trim()}
						onClick={submit}
					>
						New proxy secret
					</Button>
				</Row>
			)}
			{secrets.length === 0 ? (
				<Nothing
					title="No proxy secrets yet"
					description="Issue one per proxy, each with its own label."
				/>
			) : (
				<Table>
					<Table.Header>
						<Table.Row>
							<Table.Head>Label</Table.Head>
							<Table.Head className="max-md:hidden">Secret</Table.Head>
							<Table.Head className="whitespace-nowrap max-md:hidden">Made</Table.Head>
							<Table.Head className="whitespace-nowrap">Last used</Table.Head>
							<Table.Head>
								<Text visuallyHidden>Revoke</Text>
							</Table.Head>
						</Table.Row>
					</Table.Header>
					<Table.Body>
						{secrets.map((secret) => (
							<SecretRow key={secret.id} project={project} secret={secret} />
						))}
					</Table.Body>
				</Table>
			)}
		</Stack>
	);
}

function SecretRow({ project, secret }: { project: string; secret: ProxySecret }) {
	const queryClient = useQueryClient();
	const [confirming, setConfirming] = useState(false);
	const revoke = useMutation({
		mutationFn: () => revokeProxySecret(project, secret.id),
		onSuccess: () => queryClient.invalidateQueries({ queryKey: proxySecrets(project).queryKey }),
	});
	return (
		<Table.Row>
			<Table.Cell className="max-w-0 w-1/3">
				<Text weight="medium" wrap="pretty">
					{secret.label}
				</Text>
			</Table.Cell>
			<Table.Cell className="max-md:hidden">
				<code>{secret.mask}</code>
			</Table.Cell>
			<Table.Cell className="whitespace-nowrap max-md:hidden">
				<time dateTime={secret.created_at} title={formatMoment(secret.created_at)}>
					{formatAgo(secret.created_at)}
				</time>
			</Table.Cell>
			<Table.Cell className="whitespace-nowrap">
				{secret.last_used_at ? (
					<time dateTime={secret.last_used_at} title={formatMoment(secret.last_used_at)}>
						{formatAgo(secret.last_used_at)}
					</time>
				) : (
					<Text tone="muted">Never</Text>
				)}
			</Table.Cell>
			<Table.Cell className="text-end">
				{confirming ? (
					<Stack gap="2xs" alignItems="end">
						<Text variant="small" tone="muted" wrap="pretty">
							Its proxy's capture is refused within a minute.
						</Text>
						<Row gap="xs" justifyContent="end">
							<Button
								size="sm"
								variant="ghost"
								onClick={() => setConfirming(false)}
								disabled={revoke.isPending}
							>
								Keep
							</Button>
							<Button
								size="sm"
								variant="destructive"
								loading={revoke.isPending}
								onClick={() => revoke.mutate()}
							>
								Revoke {secret.label}
							</Button>
						</Row>
						{revoke.error && (
							<Banner variant="error" title="Not revoked" description={revoke.error.message} />
						)}
					</Stack>
				) : (
					<Button size="sm" variant="secondary-destructive" onClick={() => setConfirming(true)}>
						Revoke
					</Button>
				)}
			</Table.Cell>
		</Table.Row>
	);
}
