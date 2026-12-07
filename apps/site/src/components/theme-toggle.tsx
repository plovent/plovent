import { MoonIcon, SunIcon } from "@phosphor-icons/react/ssr";
import { useEffect, useRef } from "react";

import {
	chosenScheme,
	keepScheme,
	showScheme,
	shownScheme,
	systemScheme,
	THEME_KEY,
	toggled,
} from "../lib/theme.ts";

/**
 * The nav's theme switch: the sun while the page is light, the moon while it
 * is dark, and a press turns the page to the other (lib/theme.ts says what is
 * kept). Which mark shows, and what the button is called, is the stylesheet's
 * to say from the root's theme, so both are right before any script runs and
 * when the system changes under the page.
 *
 * The new theme opens in a circle from the button, a view transition of the
 * whole page: pressed rarely, and the one moment the whole page changes at
 * once. Where the browser has no view transitions, or motion is reduced, the
 * page simply changes.
 */
export function ThemeToggle() {
	const button = useRef<HTMLButtonElement>(null);
	// A choice made in another tab is this one's too.
	useEffect(() => {
		const follow = (event: StorageEvent) => {
			if (event.key === THEME_KEY || event.key === null) showScheme(chosenScheme());
		};
		window.addEventListener("storage", follow);
		return () => window.removeEventListener("storage", follow);
	}, []);

	const press = () => {
		const choice = toggled(shownScheme(), systemScheme());
		const change = () => {
			showScheme(choice);
			keepScheme(choice);
		};
		const root = document.documentElement;
		const from = button.current?.getBoundingClientRect();
		if (
			!from ||
			!("startViewTransition" in document) ||
			matchMedia("(prefers-reduced-motion: reduce)").matches
		) {
			change();
			return;
		}
		// The circle's middle is the button's, and it reaches the farthest corner.
		const x = from.left + from.width / 2;
		const y = from.top + from.height / 2;
		const reach = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
		root.style.setProperty("--theme-x", `${x}px`);
		root.style.setProperty("--theme-y", `${y}px`);
		root.style.setProperty("--theme-reach", `${reach}px`);
		// Marks this transition as the theme's, so no other one is drawn as a circle.
		root.dataset.themeSwitch = "";
		const tidy = () => {
			delete root.dataset.themeSwitch;
			for (const name of ["--theme-x", "--theme-y", "--theme-reach"])
				root.style.removeProperty(name);
		};
		document.startViewTransition(change).finished.then(tidy, tidy);
	};

	return (
		<button
			ref={button}
			type="button"
			className="press -mx-2 grid size-9 flex-none cursor-pointer place-items-center rounded-full text-hero-copy hover:text-accent-ink"
			onClick={press}
		>
			<SunIcon size={18} className="theme-sun" aria-hidden />
			<MoonIcon size={18} className="theme-moon" aria-hidden />
			<span className="sr-only brand-light">Switch to the dark theme</span>
			<span className="sr-only brand-dark">Switch to the light theme</span>
		</button>
	);
}
