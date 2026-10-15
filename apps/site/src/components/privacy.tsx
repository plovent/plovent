import { PrivacyChoices, PrivacyNotice } from "@plovent/vite/react";
import type { ComponentProps, ReactNode } from "react";
import { privacyUrl } from "virtual:plovent/privacy";

import { Row } from "./ui/box.tsx";
import { Text } from "./ui/text.tsx";

const FOOT_LINK =
	"cursor-pointer text-small text-muted transition-colors duration-150 ease-gentle hover:text-ink";
const TEXT_LINK =
	"cursor-pointer text-ink underline decoration-line-strong underline-offset-4 transition-colors duration-150 ease-gentle hover:decoration-ink";

/**
 * The privacy notice, and the visitor's choices, which reopen plovent's consent
 * banner: at the foot of every page, as the law asks an answer be as easy to
 * change as it was to give.
 */
export function PrivacyLinks() {
	return (
		<Row as="nav" aria-label="Privacy" flexWrap gapX="xl" gapY="s">
			<a className={FOOT_LINK} href="/privacy">
				Privacy
			</a>
			<PrivacyChoices className={FOOT_LINK} />
		</Row>
	);
}

/** The visitor's choices again, as a link in running text. */
export function ChoicesLink({ children }: { children: ReactNode }) {
	return <PrivacyChoices className={TEXT_LINK}>{children}</PrivacyChoices>;
}

/**
 * The deployment's notice, in the site's type (`privacy-notice`, in
 * styles/privacy.css). Without one, where the deployment couldn't be
 * reached as the page rendered, a link to the deployment's own copy.
 */
export function Notice({ notice }: { notice: ComponentProps<typeof PrivacyNotice>["notice"] }) {
	if (notice) return <PrivacyNotice className="privacy-notice" notice={notice} />;
	return (
		<Text as="p" wrap="pretty">
			The notice could not be fetched just now.{" "}
			{privacyUrl ? (
				<a className={TEXT_LINK} href={privacyUrl}>
					Read it where plovent publishes it.
				</a>
			) : (
				"Try again in a moment."
			)}
		</Text>
	);
}
