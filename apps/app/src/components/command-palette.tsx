/**
 * The keyboard's way around: ⌘K (Ctrl+K) opens a palette of every screen,
 * the ranges, a range typed (`6h`, `2w`), the projects, and once something
 * is typed, the saved insights and dashboards by name, read only while the
 * palette is open; `g` then a
 * screen's letter goes straight there; `?` lists the keys. Never while
 * typing in a field, and none of it animates: it's for doing things fast.
 */

import { CommandPalette } from "@cloudflare/kumo/components/command-palette";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";

import { dashboards, insights } from "../lib/queries.ts";
import { RANGES, rangeOf, TYPED_RANGE } from "../lib/search.ts";

export interface Screen {
	href: string;
	label: string;
	/** The letter after `g` that goes to it. */
	key: string;
}

interface Command {
	id: string;
	title: string;
	run: () => void;
}

interface Group {
	id: string;
	label: string;
	items: Command[];
}

/** Whether a key press is someone typing, which no shortcut takes. */
const typing = (event: KeyboardEvent) => {
	const target = event.target as HTMLElement | null;
	return (
		target?.isContentEditable ||
		target?.tagName === "INPUT" ||
		target?.tagName === "TEXTAREA" ||
		target?.tagName === "SELECT"
	);
};

export function Commands({
	screens,
	project,
	projects,
	onProject,
	open,
	onOpen,
}: {
	screens: readonly Screen[];
	/** The project whose insights and dashboards it finds. */
	project: string;
	projects: readonly { id: string; name: string }[];
	onProject: (id: string) => void;
	/** Whether the palette is open: the sidebar opens it too. */
	open: boolean;
	onOpen: (open: boolean) => void;
}) {
	const navigate = useNavigate();
	const [keys, setKeys] = useState(false);
	const [search, setSearch] = useState("");
	// Read once the palette opens, never before: most visits never open it.
	const saved = useQuery({ ...insights(project), enabled: open });
	const boards = useQuery({ ...dashboards(project), enabled: open });

	useEffect(() => {
		let pendingG = 0;
		const onKey = (event: KeyboardEvent) => {
			if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
				event.preventDefault();
				setSearch("");
				onOpen(!open);
				return;
			}
			if (event.metaKey || event.ctrlKey || event.altKey || typing(event)) return;
			if (event.key === "?") {
				setKeys(true);
				return;
			}
			if (event.key === "g") {
				pendingG = event.timeStamp;
				return;
			}
			// `g` then a screen's letter, within a second.
			if (pendingG && event.timeStamp - pendingG < 1000) {
				const screen = screens.find((one) => one.key === event.key);
				pendingG = 0;
				if (screen) {
					event.preventDefault();
					void navigate({ to: screen.href, search: (previous) => previous });
				}
			}
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [navigate, screens, open, onOpen]);

	const setRange = (range: string) =>
		void navigate({
			to: ".",
			search: (previous) => ({ ...previous, range: range === "7d" ? undefined : range }),
		});

	const groups = ((): Group[] => {
		const typed = search.trim().toLowerCase();
		const all: Group[] = [
			{
				id: "screens",
				label: "Go to",
				items: screens.map((screen) => ({
					id: `screen:${screen.href}`,
					title: screen.label,
					run: () => void navigate({ to: screen.href, search: (previous) => previous }),
				})),
			},
			{
				id: "ranges",
				label: "Range",
				items: [
					...(TYPED_RANGE.test(typed) && !(typed in RANGES)
						? [
								{
									id: `range:${typed}`,
									title: `The last ${rangeOf(typed).long}`,
									run: () => setRange(typed),
								},
							]
						: []),
					...Object.entries(RANGES).map(([range, { long }]) => ({
						id: `range:${range}`,
						title: `The last ${long}`,
						run: () => setRange(range),
					})),
				],
			},
			...(projects.length > 1
				? [
						{
							id: "projects",
							label: "Project",
							items: projects.map((project) => ({
								id: `project:${project.id}`,
								title: project.name,
								run: () => onProject(project.id),
							})),
						},
					]
				: []),
			...(typed
				? [
						{
							id: "insights",
							label: "Insight",
							items: (saved.data ?? []).map((one) => ({
								id: `insight:${one.id}`,
								title: one.name || one.derived_name || "Untitled insight",
								run: () =>
									void navigate({
										to: "/insights/$id",
										params: { id: String(one.id) },
										search: (previous) => previous,
									}),
							})),
						},
						{
							id: "dashboards",
							label: "Dashboard",
							items: (boards.data ?? []).map((one) => ({
								id: `dashboard:${one.id}`,
								title: one.name || "Untitled dashboard",
								run: () =>
									void navigate({
										to: "/dashboards/$id",
										params: { id: String(one.id) },
										search: (previous) => previous,
									}),
							})),
						},
					]
				: []),
		];
		// A typed range is offered whatever it matches; the rest by their words.
		return all
			.map((group) => ({
				...group,
				items: group.items.filter(
					(item) =>
						!typed ||
						item.id === `range:${typed}` ||
						`${group.label} ${item.title}`.toLowerCase().includes(typed),
				),
			}))
			.filter((group) => group.items.length > 0);
	})();

	const change = (next: boolean) => {
		// Asked afresh each time it opens.
		setSearch("");
		onOpen(next);
	};

	const choose = (command: Command) => {
		change(false);
		command.run();
	};

	return (
		<>
			<CommandPalette.Root
				open={open}
				onOpenChange={change}
				items={groups}
				value={search}
				onValueChange={setSearch}
				itemToStringValue={(group) => group.label}
				getSelectableItems={(all) => all.flatMap((group) => group.items)}
				onSelect={(command: Command) => choose(command)}
			>
				<CommandPalette.Input placeholder="Go to a screen, an insight, a dashboard, a range such as 6h or 2w…" />
				<CommandPalette.List>
					<CommandPalette.Results>
						{(group: Group) => (
							<CommandPalette.Group key={group.id} items={group.items}>
								<CommandPalette.GroupLabel>{group.label}</CommandPalette.GroupLabel>
								<CommandPalette.Items>
									{(command: Command) => (
										<CommandPalette.Item
											key={command.id}
											value={command}
											onClick={() => choose(command)}
										>
											{command.title}
										</CommandPalette.Item>
									)}
								</CommandPalette.Items>
							</CommandPalette.Group>
						)}
					</CommandPalette.Results>
					<CommandPalette.Empty>Nothing by that name</CommandPalette.Empty>
				</CommandPalette.List>
				<CommandPalette.Footer />
			</CommandPalette.Root>
			<Dialog.Root open={keys} onOpenChange={setKeys}>
				<Dialog>
					<div className="flex flex-col gap-4 p-6">
						<Dialog.Title>Keys</Dialog.Title>
						<dl className="flex flex-col gap-2 text-sm">
							<Key
								keys="⌘K, Ctrl+K"
								what="Go anywhere: a screen, an insight, a dashboard, a range, a project"
							/>
							{screens.map((screen) => (
								<Key key={screen.href} keys={`g ${screen.key}`} what={screen.label} />
							))}
							<Key keys="?" what="These keys" />
						</dl>
					</div>
				</Dialog>
			</Dialog.Root>
		</>
	);
}

function Key({ keys, what }: { keys: string; what: string }) {
	return (
		<div className="flex justify-between gap-6">
			<dt className="font-mono">{keys}</dt>
			<dd>{what}</dd>
		</div>
	);
}
