import { openFeedback } from "../lib/feedback.ts";

/**
 * Under the calculator: a competitor it doesn't list. The button opens the
 * feedback dialog on that kind.
 */
export function SeeOneMissing({ onOpen }: { onOpen: () => void }) {
	return (
		<p className="m-0 text-body text-ink">
			See a competitor we missed?{" "}
			<button
				type="button"
				onClick={onOpen}
				className="cursor-pointer border-0 bg-transparent p-0 text-accent-ink underline decoration-line-strong underline-offset-3 hover:decoration-accent"
			>
				Tell us
			</button>
			<span className="text-muted">
				. We&apos;re probably cheaper, and if we&apos;re not, we want to know.
			</span>
		</p>
	);
}

/** The footer's way in: opens the feedback dialog. */
export function FeedbackLink() {
	return (
		<button
			type="button"
			onClick={() => openFeedback()}
			className="cursor-pointer border-0 bg-transparent p-0 text-small text-muted transition-colors duration-150 ease-gentle hover:text-ink"
		>
			Feedback
		</button>
	);
}
