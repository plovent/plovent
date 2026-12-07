import { ContactLink, TEXT_LINK } from "./privacy.tsx";

/** Beside the sign-in: what signing in agrees to, and where what it leaves with us is said. */
export function TermsNote() {
	return (
		<p className="m-0 text-small text-muted">
			By signing in you agree to the{" "}
			<a className={TEXT_LINK} href="/terms">
				terms
			</a>
			. The{" "}
			<a className={TEXT_LINK} href="/privacy#cloudflare">
				privacy notice
			</a>{" "}
			says what signing in shows us.
		</p>
	);
}

/**
 * The terms for the site and its installer, in the privacy notice's type
 * (`privacy-notice`, in styles/privacy.css).
 */
export function TermsNotice() {
	return (
		<div className="privacy-notice">
			<section id="covers" aria-labelledby="covers-title">
				<h2 id="covers-title">What these terms cover</h2>
				<p>
					This website, its documentation and the installer at /start, which Principle Stash Inc., a
					Delaware corporation (&ldquo;we&rdquo;), runs. By using them you agree to these terms. If
					you use them for an organisation, you agree for it, and say you may.
				</p>
				<ul>
					<li>
						<strong>The software</strong> is licensed to you separately, by Principle Stash Inc.
						under the{" "}
						<a className={TEXT_LINK} href="https://www.apache.org/licenses/LICENSE-2.0">
							Apache License 2.0
						</a>
						: each release the installer reads carries the licence and its notices beside its files,
						as each package on npm does. Where the licence and these terms differ about the
						software, the licence decides.
					</li>
					<li>
						<strong>Your deployment</strong> runs in your Cloudflare account, under your agreement
						with Cloudflare. We are not a party to it.
					</li>
					<li>
						<strong>What we do with what the site learns about you</strong> is in the{" "}
						<a className={TEXT_LINK} href="/privacy">
							privacy notice
						</a>
						.
					</li>
				</ul>
			</section>
			<section id="installer" aria-labelledby="installer-title">
				<h2 id="installer-title">The installer</h2>
				<p>
					Signing in with Cloudflare lets the installer do, in the account you choose, what you ask
					of it there: make a deployment, update it, or remove it, with or without its data. It
					reads what it shows you, which the privacy notice lists, and changes nothing in an account
					without your asking.
				</p>
				<ul>
					<li>Use it only on an account you own or have the right to change.</li>
					<li>
						What it makes is yours: Workers, a bucket, tables and the rest are billed to that
						account by Cloudflare, at Cloudflare&apos;s prices. The costs this site shows are
						estimates from our measurements, not quotes.
					</li>
					<li>
						Removing a deployment with its data deletes that data for good. We keep no copy, of it
						or of anything your deployment collects: none of it comes to us.
					</li>
				</ul>
			</section>
			<section id="yours" aria-labelledby="yours-title">
				<h2 id="yours-title">What stays yours to do</h2>
				<p>
					You run your deployment and decide what it collects, so the duties that come with
					measuring a site&apos;s visitors are yours: a lawful reason to collect, a notice that is
					true, and answering your visitors&apos; requests. Plovent&apos;s consent handling and its
					generated notice are tools for that, not legal advice, and whether they are enough for
					your site is for you to settle.
				</p>
			</section>
			<section id="use" aria-labelledby="use-title">
				<h2 id="use-title">Using the site fairly</h2>
				<p>
					Don&apos;t try to break the site or get around its limits, reach another person&apos;s
					installs or account, or send through its forms what is unlawful or not yours to send. We
					may refuse or stop access for anyone who does.
				</p>
				<p>
					If you send us feedback, we may use it to improve Plovent without owing you anything for
					it.
				</p>
			</section>
			<section id="beta" aria-labelledby="beta-title">
				<h2 id="beta-title">It is a beta, as it is</h2>
				<p>
					Plovent is in beta. The site, the installer and the software come as they are, without a
					warranty of any kind, so far as the law allows: they may have faults, change, or stop.
					Keep that in mind before you rely on them for something that matters.
				</p>
				<p>
					So far as the law allows, we are not liable for losses that come from using them: among
					others, charges from Cloudflare, lost or wrong data, lost income, or time your site was
					down. Nothing here limits a liability the law does not let us limit, or takes away a right
					you have as a consumer that can&apos;t be signed away.
				</p>
			</section>
			<section id="names" aria-labelledby="names-title">
				<h2 id="names-title">Names and marks</h2>
				<p>
					Plovent&apos;s name and logo are ours; the software&apos;s licence does not license them.
					Cloudflare, PostHog and the other products named on this site belong to their owners, and
					we are not affiliated with or endorsed by any of them.
				</p>
			</section>
			<section id="law" aria-labelledby="law-title">
				<h2 id="law-title">Which law, and where</h2>
				<p>
					These terms are governed by the laws of the State of Delaware, in the United States,
					leaving aside its rules on which place&apos;s law applies. A dispute about them is for the
					state and federal courts in Delaware, which you and we both accept. If you use the site as
					a consumer, nothing here takes away a protection of the law where you live, or your right
					to bring a claim in its courts, where that law says you may.
				</p>
			</section>
			<section id="changes" aria-labelledby="changes-title">
				<h2 id="changes-title">Changes, and reaching us</h2>
				<p>
					When these terms change, the date at their head does, and the new terms hold for your use
					from then. Write to <ContactLink /> about anything in them.
				</p>
			</section>
		</div>
	);
}
