/**
 * The project's proxy secrets (API.md §8): what a site's own proxy proves
 * itself with as it passes its visitors' addresses on with capture. Listed,
 * issued with a label and shown once, and revoked, for a person whose
 * account may manage tokens and the project's settings; anyone else is told
 * how to issue one with the API. Each never expires unless it is issued to,
 * so it goes when revoked here or by the API, or at the end it was given.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { ClipboardText } from "@cloudflare/kumo/components/clipboard-text";
import { Input } from "@cloudflare/kumo/components/input";
import { Select } from "@cloudflare/kumo/components/select";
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
import { formatAgo, formatDate, formatMoment } from "../../lib/format.ts";
import { proxySecrets } from "../../lib/queries.ts";

/** A label, at most: the API's. */
const LABEL_MAX = 40;

/** When a new one stops working: never, unless chosen. */
const EXPIRES = {
	never: { label: "Never", days: null },
	"30": { label: "In 30 days", days: 30 },
	"90": { label: "In 90 days", days: 90 },
	"365": { label: "In a year", days: 365 },
} as const;
type Expires = keyof typeof EXPIRES;

const expiresAt = (choice: Expires) => {
	const { days } = EXPIRES[choice];
	return days === null ? undefined : new Date(Date.now() + days * 86_400_000).toISOString();
};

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
	const [expires, setExpires] = useState<Expires>("never");
	const [issued, setIssued] = useState<IssuedProxySecret | null>(null);
	const issue = useMutation({
		mutationFn: (named: string) => issueProxySecret(project, named, expiresAt(expires)),
		onSuccess: async (secret) => {
			setIssued(secret);
			setLabel("");
			setExpires("never");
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
						<code>PLOVENT_PROXY_SECRET</code>, never in a page.{" "}
						{issued.expires_at
							? `It stops working ${formatMoment(issued.expires_at)}: issue the proxy another before then.`
							: "It never expires: revoke it here when the proxy goes."}
					</Text>
					<ClipboardText text={issued.token} />
					<Row>
						<Button size="sm" variant="secondary" onClick={() => setIssued(null)}>
							Done
						</Button>
					</Row>
				</Stack>
			) : (
				<Stack gap="xs">
					<Row gap="s" alignItems="end" flexWrap>
						<Input
							label="Label"
							aria-describedby="proxy-secret-label"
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
						<Select
							label="Expires"
							size="sm"
							value={expires}
							onValueChange={(next) => {
								if (typeof next === "string" && next in EXPIRES) setExpires(next as Expires);
							}}
							items={Object.entries(EXPIRES).map(([value, choice]) => ({
								value,
								label: choice.label,
							}))}
						>
							{Object.entries(EXPIRES).map(([value, choice]) => (
								<Select.Option key={value} value={value}>
									{choice.label}
								</Select.Option>
							))}
						</Select>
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
					<Text id="proxy-secret-label" variant="small" tone="muted">
						The label is the proxy it's for, so a leaked one is the one revoked.
					</Text>
				</Stack>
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
							<Table.Head className="whitespace-nowrap max-md:hidden">Expires</Table.Head>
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
			<Table.Cell className="whitespace-nowrap max-md:hidden">
				{secret.expires_at ? (
					<time dateTime={secret.expires_at} title={formatMoment(secret.expires_at)}>
						{formatDate(secret.expires_at)}
					</time>
				) : (
					<Text tone="muted">Never</Text>
				)}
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
