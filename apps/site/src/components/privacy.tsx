import { PrivacyChoices, PrivacyNotice } from "@plovent/vite/react";
import type { ComponentProps, ReactNode } from "react";
import { privacyUrl } from "virtual:plovent/privacy";

import { Row, Text } from "@plovent/ui";

/** A link in the footer's row: on a phone, tall enough for a thumb. */
export const FOOT_LINK =
	"cursor-pointer text-small text-muted transition-colors duration-150 ease-gentle hover:text-ink max-split:py-2";
/** A link in running text. */
export const TEXT_LINK =
	"cursor-pointer text-ink underline decoration-line-strong underline-offset-4 transition-colors duration-150 ease-gentle hover:decoration-ink";

/**
 * The privacy notice, and the visitor's choices, which reopen Plovent's consent
 * banner: at the foot of every page, as the law asks an answer be as easy to
 * change as it was to give.
 */
export function PrivacyLinks() {
	return (
		<Row as="nav" aria-label="Privacy and terms" flexWrap gapX="xl" gapY="s">
			<a className={FOOT_LINK} href="/privacy">
				Privacy
			</a>
			<a className={FOOT_LINK} href="/terms">
				Terms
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
					Read it where Plovent publishes it.
				</a>
			) : (
				"Try again in a moment."
			)}
		</Text>
	);
}

/** Where to write about anything on this page or the terms. */
export const CONTACT = "amir@principlestash.com";

export function ContactLink() {
	return (
		<a className={TEXT_LINK} href={`mailto:${CONTACT}`}>
			{CONTACT}
		</a>
	);
}

/**
 * The site's own additions to the notice: the weather it draws, the feedback
 * form, signing in with Cloudflare and the hosted waitlist, which the
 * deployment's notice can't know about, since it describes the analytics.
 */
export function ContactNotice() {
	return (
		<div className="privacy-notice">
			<section id="weather" aria-labelledby="weather-title">
				<h2 id="weather-title">The weather on these pages</h2>
				<p>
					The sky at the top of the page and in the logo is the weather where you are. Your browser
					asks only this site for it, on every visit and before any choice about analytics, since it
					is not used to measure you:
				</p>
				<ul>
					<li>
						<strong>Where.</strong> Cloudflare, which serves this site, tells our server roughly
						where each request comes from. We round that to about ten kilometres and use the
						city&apos;s name as the label.
					</li>
					<li>
						<strong>The weather.</strong> Our server asks MET Norway, the Norwegian Meteorological
						Institute, for the forecast at that rounded point. MET Norway hears from our server, not
						from you: it gets the point and nothing about you, your IP address included.
					</li>
					<li>
						<strong>The northern and southern lights.</strong> Far enough from the equator for them
						ever to show, our server also asks NOAA&apos;s Space Weather Prediction Center how
						disturbed the Earth&apos;s magnetic field is. That is one figure for the whole planet:
						NOAA gets nothing about you, your place included.
					</li>
				</ul>
				<p>
					We keep a point&apos;s forecast for up to an hour, to ask MET Norway less often, with
					nothing in it about you. The page&apos;s analytics records the place and temperature it
					showed you as part of your visit, under the same choices as the rest of it. Where your
					place can&apos;t be told or the forecast can&apos;t be had, the page shows a sky of its
					own.
				</p>
			</section>
			<section id="contact" aria-labelledby="contact-title">
				<h2 id="contact-title">If you write to us</h2>
				<p>
					The feedback form asks what it&apos;s about, a subject, your message and your email
					address. We use them only to read what you wrote and to answer you: our legitimate
					interest in replying to someone who has written to us.
				</p>
				<ul>
					<li>
						<strong>Cloudflare</strong> runs the form&apos;s server. Its Turnstile checks that a
						person, not a bot, is sending, from signals about your browser, and its Email Service
						delivers the message to feedback@plovent.com, which it forwards to our mailbox.
					</li>
					<li>
						The page&apos;s analytics records that the form was sent and what it was about, never
						what you wrote or your address.
					</li>
					<li>
						We keep your message and address in our mailbox for as long as the conversation needs
						them, and delete them when you ask.
					</li>
				</ul>
				<p>
					To see, correct or delete what you sent, write to <ContactLink />.
				</p>
			</section>
			<section id="cloudflare" aria-labelledby="cloudflare-title">
				<h2 id="cloudflare-title">If you sign in with Cloudflare</h2>
				<p>
					Signing in shows us your Cloudflare user&apos;s id and email address, your accounts and
					your role in each, and whether Plovent is already in them. Your id, address and sign-in
					stay only in a sealed cookie in your browser. The sign-in in it lapses within the hour,
					and the cookie with it, unless you began an install, an update or a removal: then the
					cookie keeps your id and address for a day at most, so that its progress and what it shows
					once stay yours to see. Your accounts are read when shown and not kept.
				</p>
				<p>
					Before an install, to estimate what the deployment would cost, we also read the page views
					Cloudflare counted on each of that account&apos;s sites over the last week. They are shown
					to you and not kept.
				</p>
				<ul>
					<li>
						When you install Plovent, Cloudflare lets us renew your sign-in while the install runs,
						so it can finish after you close the tab. We hold it encrypted, and revoke it at
						Cloudflare the moment the install is done or stops; to carry on a stopped install, you
						sign in again.
					</li>
					<li>
						The keys Cloudflare shows only once, such as the deployment&apos;s admin token, we hold
						encrypted only while the install runs, and delete when it is done. The admin token waits
						until you have seen it once, or a day at most. An install that stopped is forgotten a
						week later. Everything else lives in your own Cloudflare account.
					</li>
				</ul>
				<p>
					To have any of it deleted sooner, write to <ContactLink />.
				</p>
			</section>
			<section id="waitlist" aria-labelledby="waitlist-title">
				<h2 id="waitlist-title">If you join the hosted waitlist</h2>
				<p>
					We keep your email address, why you joined and when, to write to you once when a hosted
					Plovent opens, and for nothing else. It is deleted then, or sooner if you ask at{" "}
					<ContactLink />.
				</p>
			</section>
		</div>
	);
}
