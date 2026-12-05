import { cx } from "@plovent/ui";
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
				. We&apos;re probably more cost effective, and if we&apos;re not, we want to know.
			</span>
		</p>
	);
}

/** Under the questions: one they didn't find. `held` keeps its place, unseen and out of reach. */
export function AskYourOwn({ held = false }: { held?: boolean }) {
	return (
		<p
			className={cx("m-0 text-body text-muted", held && "invisible")}
			aria-hidden={held || undefined}
			inert={held}
		>
			Didn&apos;t find yours?{" "}
			<button
				type="button"
				onClick={() => openFeedback("other")}
				className="cursor-pointer border-0 bg-transparent p-0 text-accent-ink underline decoration-line-strong underline-offset-3 hover:decoration-accent"
			>
				Ask us
			</button>
			, and we&apos;ll answer it here too.
		</p>
	);
}

/** The footer's way in: opens the feedback dialog. */
export function FeedbackLink() {
	return (
		<button
			type="button"
			onClick={() => openFeedback()}
			className="cursor-pointer border-0 bg-transparent p-0 text-small text-muted transition-colors duration-150 ease-gentle hover:text-ink max-split:py-2"
		>
			Feedback
		</button>
	);
}
