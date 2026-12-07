/**
 * The page's theme: the system's light or dark, unless the visitor chose the
 * other with the nav's switch. The choice is `data-theme` on the root, which
 * every stylesheet here already reads beside `prefers-color-scheme`, so a page
 * whose script never runs simply follows the system.
 *
 * The switch has two positions, not three: following the system, or the
 * opposite of what the system says now. Choosing what the system already says
 * forgets the choice rather than pinning it, so a visitor who undoes "too bright
 * right now" is back with their system's own changes of the day.
 */

export type Scheme = "light" | "dark";

/** Where the choice is kept; its absence means "as the system has it". */
export const THEME_KEY = "plovent-theme";

const isScheme = (value: unknown): value is Scheme => value === "light" || value === "dark";

/**
 * What to keep once the switch is pressed: the opposite of what is on screen,
 * or nothing where that is what the system says anyway.
 */
export function toggled(shown: Scheme, system: Scheme): Scheme | null {
	const target: Scheme = shown === "dark" ? "light" : "dark";
	return target === system ? null : target;
}

/** What the system says now. */
export const systemScheme = (): Scheme =>
	matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";

/** What the page shows now: the choice on the root, or the system's. */
export function shownScheme(): Scheme {
	const chosen = document.documentElement.dataset.theme;
	return isScheme(chosen) ? chosen : systemScheme();
}

/** The remembered choice: private windows and blocked storage throw, and remember nothing. */
export function chosenScheme(): Scheme | null {
	try {
		const kept = localStorage.getItem(THEME_KEY);
		return isScheme(kept) ? kept : null;
	} catch {
		return null;
	}
}

/** Puts a choice, or none, on the page. */
export function showScheme(choice: Scheme | null): void {
	const root = document.documentElement;
	if (choice) root.dataset.theme = choice;
	else delete root.dataset.theme;
}

/** Remembers a choice, or forgets it, where it can: the page keeps it for this view either way. */
export function keepScheme(choice: Scheme | null): void {
	try {
		if (choice) localStorage.setItem(THEME_KEY, choice);
		else localStorage.removeItem(THEME_KEY);
	} catch {
		// Held for this page view only.
	}
}

/**
 * Run in the head before anything is drawn, so a remembered choice never
 * flashes the system's theme first. Nothing else belongs here.
 */
export const THEME_BOOT = `try{var t=localStorage.getItem(${JSON.stringify(THEME_KEY)});if(t==="light"||t==="dark")document.documentElement.dataset.theme=t}catch(e){}`;
