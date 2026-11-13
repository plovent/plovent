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

/** The action the form's Turnstile widget is drawn with, which its check says back. */
export const FEEDBACK_ACTION = "feedback";

/** A subject on one line: a line break in it would end the header a mail server reads it in. */
export const oneLine = (text: string) => text.replace(/[\r\n]+/gu, " ").trim();

/** Turnstile's verdict on a token, as its siteverify answers. */
export interface Verdict {
	success?: boolean;
	hostname?: string;
	action?: string;
	metadata?: { result_with_testing_key?: boolean };
}

/**
 * Whether Turnstile's verdict passes the form on this host: a success, for
 * the form's own action, solved on the page's own host, so a token from
 * another widget's page or another form won't do. Cloudflare's test keys,
 * which stand in on localhost, answer no action and "example.com", and say
 * so (`result_with_testing_key`), which a real secret's answer never does.
 */
export const passes = (verdict: Verdict | null, host: string) =>
	verdict?.success === true &&
	(verdict.metadata?.result_with_testing_key === true ||
		(verdict.action === FEEDBACK_ACTION && verdict.hostname === host));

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
