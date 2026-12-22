/**
 * The app's frame, in Kumo, the library Cloudflare's own dashboard is built
 * with: a sidebar of the deployment's projects and screens beside the page.
 */

import { Link } from "@cloudflare/kumo/components/link";
import { Select } from "@cloudflare/kumo/components/select";
import { Sidebar } from "@cloudflare/kumo/components/sidebar";
import { Tabs } from "@cloudflare/kumo/components/tabs";
import { type Icon, MagnifyingGlassIcon, UserCircleIcon } from "@phosphor-icons/react";
import { LinkProvider } from "@cloudflare/kumo/utils";
import { type ReactNode, useEffect, useState } from "react";

import { AppLink } from "./app-link.tsx";

/** Kumo picks light or dark from `data-mode`, so follow the system's into it. */
function useMode() {
	const [dark, setDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
	useEffect(() => {
		const system = matchMedia("(prefers-color-scheme: dark)");
		const read = () => setDark(system.matches);
		system.addEventListener("change", read);
		return () => system.removeEventListener("change", read);
	}, []);
	useEffect(() => {
		document.documentElement.dataset.mode = dark ? "dark" : "light";
	}, [dark]);
}

/** The palette's keys, as this machine's keyboard has them. */
const FIND_KEYS = /Mac|iP(hone|ad)/.test(navigator.userAgent) ? "⌘K" : "Ctrl K";

const FOLDED = "plovent.sidebar-folded";

/** Kumo's sidebar is a drawer over the page under this width (its `mobileBreakpoint`). */
const PHONE = "(max-width: 767px)";

/**
 * Whether the sidebar is open. Beside the page, it is as the person left it,
 * kept in this browser. On a phone it is a drawer over the page, which starts
 * closed on every load and is never kept: Kumo opens the drawer whenever it is
 * told the sidebar is open, so the kept answer, open by default, covered each
 * screen as it loaded.
 */
function useSidebarOpen() {
	const [open, setOpen] = useState(() => {
		try {
			return localStorage.getItem(FOLDED) !== "1";
		} catch {
			return true;
		}
	});
	const [phone, setPhone] = useState(() => matchMedia(PHONE).matches);
	const [drawer, setDrawer] = useState(false);
	useEffect(() => {
		const query = matchMedia(PHONE);
		const read = () => setPhone(query.matches);
		query.addEventListener("change", read);
		return () => query.removeEventListener("change", read);
	}, []);
	const change = (next: boolean) => {
		setOpen(next);
		try {
			localStorage.setItem(FOLDED, next ? "0" : "1");
		} catch {
			// Storage refused: it opens as the default next time.
		}
	};
	return phone
		? ([drawer, setDrawer, () => setDrawer(false)] as const)
		: ([open, change, () => {}] as const);
}

export interface NavItem {
	href: string;
	label: string;
	icon: Icon;
	active: boolean;
}

/** Screens of one kind, under its name; the first group has none. */
export interface NavGroup {
	label?: string;
	items: readonly NavItem[];
}

export interface ProjectChoice {
	id: string;
	name: string;
}

/** The whole frame: the sidebar, and the page beside it. */
export function AppFrame({
	deployment,
	projects,
	project,
	onProjectChange,
	nav,
	onFind,
	account,
	notice,
	children,
}: {
	/** The deployment's host, said under the mark. */
	deployment: string;
	projects: readonly ProjectChoice[];
	project: string;
	onProjectChange: (id: string) => void;
	nav: readonly NavGroup[];
	/** Opens the command palette, as ⌘K does. */
	onFind: () => void;
	/** The person's account page, where the host has one. */
	account?: string | undefined;
	/** A word to the person above every screen. */
	notice?: ReactNode;
	children: ReactNode;
}) {
	useMode();
	// `leave` closes the phone's drawer once a screen is chosen from it.
	const [open, setOpen, leave] = useSidebarOpen();
	return (
		<LinkProvider component={AppLink}>
			{/*
				The frame is the screen's height, the page scrolling inside it, so the rail runs top to
				bottom. It folds to its icons, as Cloudflare's dashboard does, its toggle at its foot,
				and opens over the page while the pointer or focus is on it. Folded stays folded.
			*/}
			<Sidebar.Provider
				open={open}
				onOpenChange={setOpen}
				collapsible="icon"
				peekable
				className="h-svh"
			>
				<Sidebar>
					<Sidebar.Header>
						<div className="flex min-w-0 items-center gap-2.5">
							<img src={`${import.meta.env.BASE_URL}mark.png`} alt="" className="size-6" />
							<div className="sidebar-fade flex min-w-0 flex-col leading-tight">
								<span className="font-semibold text-kumo-strong">Plovent</span>
								<span className="truncate text-xs text-kumo-subtle">{deployment}</span>
							</div>
						</div>
					</Sidebar.Header>
					<Sidebar.Content>
						{projects.length > 1 && (
							<Sidebar.Group>
								<Sidebar.GroupLabel>Project</Sidebar.GroupLabel>
								<div className="sidebar-fold">
									<div className="p-px">
										<Select
											className="w-full"
											aria-label="Project"
											value={project}
											onValueChange={(id) => {
												if (typeof id === "string") onProjectChange(id);
											}}
											items={projects.map((p) => ({ value: p.id, label: p.name }))}
										>
											{projects.map((p) => (
												<Select.Option key={p.id} value={p.id}>
													{p.name}
												</Select.Option>
											))}
										</Select>
									</div>
								</div>
							</Sidebar.Group>
						)}
						<Sidebar.Group>
							<Sidebar.Menu>
								<Sidebar.MenuButton
									icon={MagnifyingGlassIcon}
									aria-keyshortcuts="Meta+K Control+K"
									onClick={() => {
										leave();
										onFind();
									}}
								>
									<span className="flex w-full items-center justify-between gap-2 text-kumo-subtle">
										Find anything
										<kbd className="font-mono text-xs" aria-hidden>
											{FIND_KEYS}
										</kbd>
									</span>
								</Sidebar.MenuButton>
							</Sidebar.Menu>
						</Sidebar.Group>
						{nav.map((group) => (
							<Sidebar.Group key={group.label ?? ""}>
								{group.label && <Sidebar.GroupLabel>{group.label}</Sidebar.GroupLabel>}
								<Sidebar.Menu>
									{group.items.map((item) => (
										<Sidebar.MenuButton
											key={item.href}
											href={item.href}
											icon={item.icon}
											active={item.active}
											onClick={leave}
										>
											{item.label}
										</Sidebar.MenuButton>
									))}
								</Sidebar.Menu>
							</Sidebar.Group>
						))}
					</Sidebar.Content>
					<Sidebar.Footer>
						{account && (
							<Sidebar.Menu>
								<Sidebar.MenuButton href={account} icon={UserCircleIcon}>
									Account
								</Sidebar.MenuButton>
							</Sidebar.Menu>
						)}
						<Sidebar.Trigger />
					</Sidebar.Footer>
				</Sidebar>
				<main className="min-w-0 flex-1 overflow-y-auto bg-kumo-canvas">
					{/* The page's column, as Cloudflare's dashboard lays out each of its pages. */}
					<div className="mx-auto flex w-full max-w-page flex-col px-6 py-6 md:px-8 md:py-8 lg:px-10 lg:py-9">
						{notice && <div className="pb-4">{notice}</div>}
						{children}
					</div>
				</main>
			</Sidebar.Provider>
		</LinkProvider>
	);
}

/**
 * A screen's head: its title, and its controls opposite. A screen of one
 * thing names the list it's from above its title, and says what it is under.
 */
export function PageHeader({
	title,
	up,
	description,
	children,
}: {
	title: string;
	/** The list this screen is one of. */
	up?: { href: string; label: string };
	description?: ReactNode;
	children?: ReactNode;
}) {
	// The tab named for its screen, so several open are told apart.
	useEffect(() => {
		document.title = `${title} · Plovent`;
		return () => {
			document.title = "Plovent";
		};
	}, [title]);
	return (
		<header className="flex flex-wrap items-center gap-x-4 gap-y-3 pb-4 lg:pb-6">
			<div className="me-auto flex min-w-0 flex-col gap-1">
				{up && (
					<span className="w-fit text-sm">
						<Link href={up.href}>{up.label}</Link>
					</span>
				)}
				<div className="flex min-w-0 items-center gap-3">
					{/*
						On a phone the sidebar is a drawer, closed, so its own toggle is out of reach.
						This one stays beside the title, whatever is said above and under it.
					*/}
					<span className="flex-none md:hidden">
						<Sidebar.Trigger />
					</span>
					<h1 className="min-w-0 break-words text-xl font-semibold text-kumo-default">{title}</h1>
				</div>
				{description && <div className="text-sm text-kumo-subtle">{description}</div>}
			</div>
			{children}
		</header>
	);
}

/** A choice of a few, side by side: a range, a view. */
export function Segmented({
	label,
	value,
	options,
	onChange,
}: {
	label: string;
	value: string;
	options: ReadonlyArray<{ value: string; label: string }>;
	onChange: (value: string) => void;
}) {
	return (
		<Tabs
			variant="segmented"
			size="sm"
			value={value}
			onValueChange={onChange}
			tabs={options.map((option) => ({ value: option.value, label: option.label }))}
			aria-label={label}
		/>
	);
}

/** A screen's body: its cards on a grid, two columns when there's room. */
export function PageBody({ children }: { children: ReactNode }) {
	return <div className="grid grid-cols-2 gap-4 max-lg:grid-cols-1">{children}</div>;
}
