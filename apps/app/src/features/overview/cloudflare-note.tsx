/**
 * Why a card has less than it could: Cloudflare's side of it is not set up,
 * couldn't be read, or covers part of the range. The card still answers, so
 * this is a quiet line under it, not a warning over it; what Cloudflare said
 * word for word, which only whoever set it up can act on, is a press away.
 */

import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { Link } from "@cloudflare/kumo/components/link";
import { Stack, Text } from "@plovent/ui";

export function CloudflareNote({
	says,
	detail,
	docs,
}: {
	/** What is missing, and what the card shows without it. */
	says: string;
	/** Cloudflare's own words, or the deployment's. */
	detail?: string | null | undefined;
	docs: string;
}) {
	return (
		<Stack gap="2xs">
			<Text variant="small" tone="muted" wrap="pretty">
				{says}{" "}
				<Link href={docs} target="_blank" rel="noreferrer">
					How it's set up
				</Link>
			</Text>
			{detail && (
				<Collapsible.Root>
					<Collapsible.DefaultTrigger>Why</Collapsible.DefaultTrigger>
					<Collapsible.DefaultPanel>
						<Text variant="small" tone="muted" wrap="pretty">
							{detail}
						</Text>
					</Collapsible.DefaultPanel>
				</Collapsible.Root>
			)}
		</Stack>
	);
}
