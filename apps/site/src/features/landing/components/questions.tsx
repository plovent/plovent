import { FaqList } from "../../../components/faq.tsx";
import { AskYourOwn } from "../../../components/feedback-prompt.tsx";
import { Section } from "../../../components/section.tsx";
import { Tweak } from "../../../components/tweak.tsx";
import { Box } from "../../../components/ui/box.tsx";
import { live } from "../../../lib/live/live.ts";
import { FAQ } from "../compare/compare.data.ts";

/** The questions people ask before they sign in, answered from the docs. */
export function Questions() {
	return (
		<Section id="faq" title="Questions">
			<FaqList
				items={FAQ}
				onOpen={(index, summary) =>
					live.capture("faq_opened", { question: FAQ[index]?.q ?? "" }, summary)
				}
			/>
			{/* Its line is there from the start, unseen, so arriving moves nothing below it. */}
			<Tweak slot="faq-ask">
				{(variant) => (
					<Box paddingTop="l">
						<AskYourOwn held={variant === 0} />
					</Box>
				)}
			</Tweak>
		</Section>
	);
}
