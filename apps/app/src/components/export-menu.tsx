/**
 * What a result can be taken away as: a CSV file, its rows to paste, or a
 * link to it. The link is the page's own address with the project named in
 * it, which the address leaves out for whoever's first project it is.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { DropdownMenu } from "@cloudflare/kumo/components/dropdown";
import {
	CheckIcon,
	CopyIcon,
	DownloadSimpleIcon,
	ExportIcon,
	LinkSimpleIcon,
} from "@phosphor-icons/react";
import { useRouter } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { useProject } from "../lib/search.ts";
import { downloadCsv, type Table, toTabbed } from "../lib/table.ts";

/** How long the button says what it copied. */
const SAID_MS = 2000;

export function ExportMenu({
	title,
	table,
}: {
	/** Names the file. */
	title: string;
	/** The rows, once there are any: until then there is only the link. */
	table?: Table | null | undefined;
}) {
	const router = useRouter();
	const project = useProject();
	const [said, setSaid] = useState<string | null>(null);
	useEffect(() => {
		if (said === null) return;
		const timer = setTimeout(() => setSaid(null), SAID_MS);
		return () => clearTimeout(timer);
	}, [said]);
	const copy = async (text: string, done: string) => {
		// Refused where the page isn't secure, or the person said no.
		try {
			await navigator.clipboard.writeText(text);
			setSaid(done);
		} catch {
			setSaid("Couldn't copy");
		}
	};
	const has = table !== null && table !== undefined && table.rows.length > 0;
	return (
		<DropdownMenu>
			<DropdownMenu.Trigger>
				<Button size="sm" variant="secondary" icon={said ? <CheckIcon /> : <ExportIcon />}>
					<span aria-live="polite">{said ?? "Export"}</span>
				</Button>
			</DropdownMenu.Trigger>
			<DropdownMenu.Content>
				{has && (
					<>
						<DropdownMenu.Item icon={DownloadSimpleIcon} onClick={() => downloadCsv(title, table)}>
							Download CSV
						</DropdownMenu.Item>
						<DropdownMenu.Item
							icon={CopyIcon}
							onClick={() => void copy(toTabbed(table), "Copied the rows")}
						>
							Copy the rows
						</DropdownMenu.Item>
					</>
				)}
				<DropdownMenu.Item
					icon={LinkSimpleIcon}
					onClick={() => {
						const { href } = router.buildLocation({
							to: ".",
							search: ((previous: object) => ({ ...previous, project: project.id })) as never,
						});
						void copy(new URL(href, location.origin).href, "Copied the link");
					}}
				>
					Copy the link
				</DropdownMenu.Item>
			</DropdownMenu.Content>
		</DropdownMenu>
	);
}
