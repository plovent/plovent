/**
 * Opens the feedback dialog from anywhere on the page: the calculator's
 * "a competitor we missed", the footer's link. The dialog listens; a caller
 * says which kind of feedback to start on.
 */

/** The kinds of feedback, in the order the form offers them. */
export const FEEDBACK_KINDS = [
	{ id: "idea", label: "An idea" },
	{ id: "problem", label: "Something broke" },
	{ id: "competitor", label: "A competitor we missed" },
	{ id: "pricing", label: "Pricing" },
	{ id: "other", label: "Something else" },
] as const;

export type FeedbackKind = (typeof FEEDBACK_KINDS)[number]["id"];

const listeners = new Set<(kind: FeedbackKind) => void>();

/** Opens the dialog on `kind`. */
export const openFeedback = (kind: FeedbackKind = "idea") => {
	for (const listener of listeners) listener(kind);
};

/** Called with the kind whenever something opens the dialog. Returns an unsubscribe. */
export const onOpenFeedback = (listener: (kind: FeedbackKind) => void) => {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
};
