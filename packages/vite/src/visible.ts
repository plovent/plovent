/**
 * When an `<Experiment visible>`'s branch is first seen: its own chunk,
 * loaded only by an experiment that asks to be reported once seen rather
 * than once shown.
 */

interface Observed {
	readonly isIntersecting: boolean;
}

interface Observer {
	observe(target: unknown): void;
	disconnect(): void;
}

type ObserverClass = new (callback: (entries: readonly Observed[]) => void) => Observer;

/**
 * Calls `seen` once any of the wrapper's elements is on screen, and returns
 * what stops watching. A wrapper with no element (text alone), or a browser
 * with no `IntersectionObserver`, is taken as seen at once: an exposure is
 * reported late rather than never.
 */
export function whenVisible(
	wrapper: { readonly children: ArrayLike<unknown> },
	seen: () => void,
): () => void {
	const Observer = (globalThis as { IntersectionObserver?: ObserverClass }).IntersectionObserver;
	const elements = Array.from(wrapper.children);
	if (!Observer || elements.length === 0) {
		seen();
		return () => {};
	}
	const observer = new Observer((entries) => {
		if (!entries.some((entry) => entry.isIntersecting)) return;
		observer.disconnect();
		seen();
	});
	for (const element of elements) observer.observe(element);
	return () => observer.disconnect();
}
