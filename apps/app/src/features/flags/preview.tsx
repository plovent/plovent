/**
 * A preview link for one of a flag's experiment variants (API.md §5.46): the
 * site's own page, which shows that variant to whoever opens it, a draft's
 * too, so someone with no account anywhere looks before it's launched. The
 * site's Worker shows a small bar on it with the way out, counts no exposure
 * and keeps it out of search. Anyone who may read the flag makes one; each
 * is in the flag's record of changes.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { ClipboardText } from "@cloudflare/kumo/components/clipboard-text";
import { Input } from "@cloudflare/kumo/components/input";
import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { EyeIcon } from "@phosphor-icons/react";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";

import { previewFlag } from "../../lib/api.ts";
import { formatMoment } from "../../lib/format.ts";
import { useProject } from "../../lib/search.ts";

/** How long a link lasts: an hour unless chosen, a week at most. */
const LASTS = {
	"3600": "An hour",
	"86400": "A day",
	"604800": "A week",
} as const;
type Lasts = keyof typeof LASTS;

/** Where the page last previewed is kept, per project: the site's address rarely changes. */
const remembered = (project: string) => `plovent:preview-page:${project}`;

function lastPage(project: string): string {
	try {
		return localStorage.getItem(remembered(project)) ?? "";
	} catch {
		return "";
	}
}

function keepPage(project: string, page: string) {
	try {
		localStorage.setItem(remembered(project), page);
	} catch {
		// not kept, then: typed again next time
	}
}

/** Whether the page is one a link may open: `https://`, or `http://` on this machine. */
export function pageProblem(page: string): string | undefined {
	if (page.trim() === "") return undefined;
	try {
		const url = new URL(page.trim());
		const local = /^(?:localhost|127\.0\.0\.1|\[::1\])$|\.localhost$/u.test(url.hostname);
		if (url.protocol === "https:" || (url.protocol === "http:" && local)) return undefined;
		return "The site's page, starting https://";
	} catch {
		return "The page's whole address, starting https://";
	}
}

export function PreviewLink({
	flagKey,
	variants,
	onMade,
}: {
	flagKey: string;
	/** The variants' keys, the control's first. */
	variants: readonly string[];
	onMade?: () => Promise<unknown>;
}) {
	const project = useProject();
	const queryClient = useQueryClient();
	const [variant, setVariant] = useState(variants.find((key) => key !== "control") ?? variants[0]);
	const [page, setPage] = useState(() => lastPage(project.id));
	const [lasts, setLasts] = useState<Lasts>("3600");
	const make = useMutation({
		mutationFn: () =>
			previewFlag(project.id, flagKey, {
				variant: variant ?? "",
				url: page.trim(),
				expires_in: Number(lasts),
			}),
		onSuccess: async () => {
			keepPage(project.id, page.trim());
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: ["flags", project.id] }),
				onMade?.(),
			]);
		},
	});
	const problem = pageProblem(page);
	const ready = variant !== undefined && page.trim() !== "" && !problem;
	return (
		<Stack gap="m">
			<Text variant="small" tone="muted" wrap="pretty">
				A link to the site's own page that shows one variant to whoever opens it, before launch too,
				so someone can look without an account. Their visit counts as no exposure, and the page
				shows a small bar to leave it.
			</Text>
			<Row gap="s" alignItems="end" flexWrap>
				<Select
					label="Variant"
					size="sm"
					value={variant}
					onValueChange={(next) => {
						if (typeof next === "string") {
							setVariant(next);
							make.reset();
						}
					}}
					items={variants.map((key) => ({ value: key, label: key }))}
				>
					{variants.map((key) => (
						<Select.Option key={key} value={key}>
							{key}
						</Select.Option>
					))}
				</Select>
				<Input
					label="Page"
					size="sm"
					type="url"
					inputMode="url"
					autoComplete="url"
					placeholder="https://example.com/pricing"
					value={page}
					onChange={(event) => {
						setPage(event.target.value);
						make.reset();
					}}
					onKeyDown={(event) => {
						if (event.key === "Enter" && ready && !make.isPending) make.mutate();
					}}
					error={problem ?? make.error?.message}
				/>
				<Select
					label="Lasts"
					size="sm"
					value={lasts}
					onValueChange={(next) => {
						if (typeof next === "string" && next in LASTS) {
							setLasts(next as Lasts);
							make.reset();
						}
					}}
					items={Object.entries(LASTS).map(([value, label]) => ({ value, label }))}
				>
					{Object.entries(LASTS).map(([value, label]) => (
						<Select.Option key={value} value={value}>
							{label}
						</Select.Option>
					))}
				</Select>
				<Button
					size="sm"
					variant="secondary"
					icon={<EyeIcon />}
					loading={make.isPending}
					disabled={!ready}
					onClick={() => make.mutate()}
				>
					Make a preview link
				</Button>
			</Row>
			{make.data && (
				<Stack gap="xs" aria-live="polite">
					<ClipboardText text={make.data.url} />
					<Text variant="small" tone="muted">
						Shows <code>{make.data.variant}</code> until {formatMoment(make.data.expires_at)}.
						Whoever opens it keeps seeing it across the site, in that browser, for an hour or until
						they exit from the bar; its token leaves the address bar at once.{" "}
						<Link href={make.data.url} target="_blank" rel="noreferrer">
							Open it
						</Link>
					</Text>
				</Stack>
			)}
		</Stack>
	);
}
