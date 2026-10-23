import { FeedbackDialog } from "../../../components/feedback-dialog.tsx";
import { live } from "../../../lib/live/live.ts";
import { feedbackConfig, sendFeedback } from "../feedback/server.ts";

/** The feedback dialog, wired to its server: mounted once, opened from anywhere with `openFeedback`. */
export function Feedback() {
	return (
		<FeedbackDialog
			siteKey={async () => (await feedbackConfig()).siteKey}
			onSend={async (fields, form) => {
				live.capture("feedback_sent", { kind: fields.kind }, form);
				try {
					const result = await sendFeedback({ data: fields });
					return result.ok ? "sent" : result.reason;
				} catch {
					return "failed";
				}
			}}
		/>
	);
}
