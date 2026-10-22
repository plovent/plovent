/**
 * The command that adds a package to a site, once per package manager, as
 * obrigado.dev's install picker has it: pnpm first, the one plovent's own
 * docs and skills use, then bun, npm, yarn and nub. Each adds it as a dev
 * dependency, as the docs' `pnpm add -D` does, since the plugins run at
 * build time only.
 *
 * The choice is remembered in this browser, and shared by every picker on
 * the page, so choosing npm once makes every command npm's.
 */

export const PACKAGE_MANAGERS = [
	{ id: "pnpm", label: "pnpm", addDev: "pnpm add -D" },
	{ id: "bun", label: "bun", addDev: "bun add -d" },
	{ id: "npm", label: "npm", addDev: "npm install -D" },
	{ id: "yarn", label: "yarn", addDev: "yarn add -D" },
	// Node with a pnpm-shaped installer (nubjs.com/docs: `nub add -E -D react`).
	{ id: "nub", label: "nub", addDev: "nub add -D" },
] as const;

export type PackageManagerId = (typeof PACKAGE_MANAGERS)[number]["id"];

/** What renders before anyone has chosen, and on the server. */
export const DEFAULT_MANAGER: PackageManagerId = "pnpm";

const STORAGE_KEY = "plovent-pm";
const CHANGED = "plovent-pm-change";

export const isPackageManagerId = (value: unknown): value is PackageManagerId =>
	PACKAGE_MANAGERS.some((manager) => manager.id === value);

/** `pnpm add -D @plovent/vite`, in the manager chosen. */
export function addDevCommand(id: PackageManagerId, pkg: string): string {
	const manager = PACKAGE_MANAGERS.find((one) => one.id === id) ?? PACKAGE_MANAGERS[0];
	return `${manager.addDev} ${pkg}`;
}

/** The remembered choice, or the default: private windows and blocked storage throw. */
export function chosenManager(): PackageManagerId {
	try {
		const remembered = localStorage.getItem(STORAGE_KEY);
		return isPackageManagerId(remembered) ? remembered : DEFAULT_MANAGER;
	} catch {
		return DEFAULT_MANAGER;
	}
}

/** Chooses a manager for every picker on the page, and remembers it where it can. */
export function chooseManager(id: PackageManagerId): void {
	try {
		localStorage.setItem(STORAGE_KEY, id);
	} catch {
		// Held for this page view only.
	}
	window.dispatchEvent(new Event(CHANGED));
}

/** useSyncExternalStore's subscribe: this page's choices, and another tab's. */
export function onManagerChange(changed: () => void): () => void {
	const storage = (event: StorageEvent) => event.key === STORAGE_KEY && changed();
	window.addEventListener(CHANGED, changed);
	window.addEventListener("storage", storage);
	return () => {
		window.removeEventListener(CHANGED, changed);
		window.removeEventListener("storage", storage);
	};
}
