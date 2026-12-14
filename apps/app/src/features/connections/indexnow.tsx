/**
 * IndexNow on the Connections page (API.md §5.72): a switch for the
 * project's `indexnow` setting, the key files the site serves, and the
 * daily site audit's last post, a 403 said as the key file not reachable
 * yet with the URL to open. Its key is public by design; Google takes no
 * IndexNow, and Cloudflare's Crawler Hints does the same from Cloudflare's
 * side.
 */

import { Badge } from "@cloudflare/kumo/components/badge";
import { Banner } from "@cloudflare/kumo/components/banner";
import { Link } from "@cloudflare/kumo/components/link";
import { Switch } from "@cloudflare/kumo/components/switch";
import { InfoIcon } from "@phosphor-icons/react";
import { Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient, useSuspenseQuery } from "@tanstack/react-query";

import { Breaks } from "../../components/bits.tsx";
import { Nothing } from "../../components/states.tsx";
import { changeIndexNow, type IndexNowPost, mayChange } from "../../lib/api.ts";
import { formatAgo, formatCount, formatMoment } from "../../lib/format.ts";
import { indexNow, settings } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { formatSearchDay } from "../search/search.ts";

const DOCS = "https://plovent.com/docs/search#indexnow";

const OUTCOME: Record<
	IndexNowPost["outcome"],
	{ label: string; variant: "success" | "warning" | "error" | "secondary" }
> = {
	accepted: { label: "Taken", variant: "success" },
	pending_key: { label: "Taken, key checked next", variant: "success" },
	bad_request: { label: "Refused", variant: "error" },
	key_not_valid: { label: "Key file not reachable", variant: "warning" },
	unprocessable: { label: "Refused", variant: "error" },
	too_many: { label: "Too many posts", variant: "warning" },
	failed: { label: "No answer", variant: "warning" },
};

export function IndexNow() {
	const project = useProject();
	const queryClient = useQueryClient();
	const { data } = useSuspenseQuery(indexNow(project.id));
	const writes = mayChange("project:write");
	const turn = useMutation({
		mutationFn: (on: boolean) => changeIndexNow(project.id, on),
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: indexNow(project.id).queryKey }),
				queryClient.invalidateQueries({ queryKey: settings(project.id).queryKey }),
			]);
		},
	});
	if (data === null) {
		return (
			<Nothing
				title="IndexNow isn't set up here"
				description="This deployment doesn't answer for IndexNow yet, or your account may not read it."
			/>
		);
	}
	const last = data.last_post;
	return (
		<Stack gap="m">
			<Text variant="small" tone="muted" wrap="pretty">
				Each day the site audit posts the sitemap pages that are new, or whose <code>lastmod</code>{" "}
				moved, to IndexNow, which Bing, Yandex, Seznam, Naver, Yep and others share. Google doesn't
				take IndexNow. For a site on a Cloudflare zone, Cloudflare's Crawler Hints does the same
				from Cloudflare's side with one switch.{" "}
				<Link href={DOCS} target="_blank" rel="noreferrer">
					How it works
				</Link>
			</Text>
			<Switch
				label="Post changed pages to IndexNow"
				checked={data.indexnow}
				disabled={turn.isPending || !writes || data.status === "not_configured"}
				transitioning={turn.isPending}
				onCheckedChange={(on) => turn.mutate(on)}
			/>
			{turn.isError && (
				<Banner variant="error" title="Not changed" description={turn.error.message} />
			)}
			{data.status !== "on" && data.status !== "off" && data.detail && (
				<Text variant="small" tone="muted" wrap="pretty">
					{data.detail}
				</Text>
			)}
			{data.indexnow && data.key_files.length > 0 && (
				<Stack gap="2xs">
					<Text variant="small" weight="medium">
						Key files
					</Text>
					<Text variant="small" tone="muted" wrap="pretty">
						Your site's <code>@plovent/worker</code> serves the key at each, as IndexNow checks a
						post by. The key is public by design.
					</Text>
					{data.key_files.map((file) => (
						<Text key={file} variant="small">
							<Link href={file} target="_blank" rel="noreferrer">
								<Breaks>{file}</Breaks>
							</Link>
						</Text>
					))}
				</Stack>
			)}
			{data.indexnow && (
				<Text variant="small" tone="muted" wrap="pretty" aria-live="polite">
					{data.baseline_day
						? `Since ${formatSearchDay(data.baseline_day)}, the first audit with it on, which took the sitemaps as they were and posted nothing. ${data.pending > 0 ? `${formatCount(data.pending)} ${data.pending === 1 ? "page waits" : "pages wait"} for the next post.` : "Nothing waits to be posted."}`
						: "The next daily audit takes the sitemaps as they are and posts nothing; the one after posts what changed."}
				</Text>
			)}
			{last ? <LastPost post={last} /> : null}
		</Stack>
	);
}

/** The last post: when, how many pages for which host, and what IndexNow said. */
function LastPost({ post }: { post: IndexNowPost }) {
	const outcome = OUTCOME[post.outcome];
	return (
		<Stack gap="2xs">
			<Text variant="small">
				{"Last post "}
				<time dateTime={post.at} title={formatMoment(post.at)}>
					{formatAgo(post.at)}
				</time>
				{`: ${formatCount(post.count)} ${post.count === 1 ? "page" : "pages"} of ${post.host}`}
				{post.status !== null ? `, answered ${post.status}` : ""}{" "}
				<Badge variant={outcome.variant}>{outcome.label}</Badge>
			</Text>
			{post.outcome === "key_not_valid" ? (
				<Banner
					variant="alert"
					icon={<InfoIcon weight="fill" />}
					title="The key file isn't reachable yet"
					description={
						<>
							Open{" "}
							{/* Inline, not Kumo's inline-flex: a long address would stand on lines of its own. */}
							<Link href={post.key_location} target="_blank" rel="noreferrer" className="inline!">
								<Breaks>{post.key_location}</Breaks>
							</Link>
							: it must answer the key as plain text. It does once your site runs a{" "}
							<code>@plovent/worker</code> that serves it, reading the local flags feed (its{" "}
							<code>Site</code> binding, or <code>PLOVENT_FLAGS_TOKEN</code>). These pages are
							posted again with the next audit.
						</>
					}
				/>
			) : post.outcome !== "accepted" && post.outcome !== "pending_key" ? (
				<Text variant="small" tone="muted" wrap="pretty">
					{post.message}
				</Text>
			) : null}
		</Stack>
	);
}
