import { FaqList } from "../../../components/faq.tsx";
import { Section } from "../../../components/section.tsx";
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
		</Section>
	);
}
