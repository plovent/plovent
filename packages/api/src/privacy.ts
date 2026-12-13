/**
 * A project's privacy notice (API.md §5.46), written from what the
 * deployment and the project actually do, never from a template the site
 * fills in: who runs the site, and how to reach them, where it says; what is
 * collected, given the products offered and their settings; the cookies, and
 * when they are set; counting without them before consent; how long each kind
 * of data is kept; who processes it and where; the ad platforms it measures
 * its ads with, what each is sent, and when; and how erasure works. Plain
 * and short, for a site to publish as it is, as Markdown or HTML, or to
 * render itself from JSON.
 */

import {
	CONSENT_COUNTRIES,
	COOKIE_COUNTRIES,
	type CookielessMode,
	HASH_COUNTRIES,
	STRICT_COUNTRIES,
	VISIT_COUNTRIES,
} from "@plovent/cookieless/portable";
import {
	AD_OPT_OUT_COUNTRIES,
	AD_PARTNERS,
	privacyContactKind,
	type RecordingRetention,
} from "@plovent/schema";
import type { ProjectSettings } from "./settings.ts";

/** What the notice needs of the deployment beyond the API's own, per project. */
export interface PrivacyFacts {
	/** The project's replay switch, where the deployment records: how long, and console lines. */
	recordings: { retention: RecordingRetention; console_logs: boolean } | null;
	/** Heatmaps' points kept: the project's `heatmaps_opt_in`, where the deployment has their table. */
	heatmaps: boolean;
	/** posthog-js's dead clicks: the project's `capture_dead_clicks`. */
	dead_clicks: boolean;
	/** Whether cookieless counting runs: the `COOKIELESS` object bound. */
	cookieless: boolean;
	/** Whether the pages a site's server serves are counted as plain numbers: `PAGE_TALLIES` bound. */
	pages_served?: boolean;
	/**
	 * Days the project's events are kept from the day they arrived, which the
	 * daily job deletes them after (API.md §3.10): its `events_retention_days`
	 * in `PROJECTS`, else `EVENTS_RETENTION_DAYS`; null for until deleted.
	 */
	events_retention_days: number | null;
	/** Days heatmaps' points are kept from the day they arrived: `HEATMAPS_RETENTION_DAYS`, 90 unless set. */
	heatmaps_retention_days: number;
	/**
	 * Days the daily backup keeps each copy it makes of the tables' files
	 * (`BACKUP_RETENTION_DAYS`, 21 unless set), where the deployment keeps one
	 * (`BACKUP` bound, docs/recovery.md §6): an erased person's rows leave it
	 * that long, and a day of R2's lifecycle, after they leave the tables'
	 * bucket. Null, or left out, where it keeps none.
	 */
	backup_retention_days?: number | null;
	/**
	 * Days at most an event the deployment was sent and could not store is
	 * kept to be stored again, as it arrived: in the ingest queue, its
	 * dead-letter queue, and then kept dead `DEAD_LETTER_DAYS` (API.md §4.8).
	 * Null, or left out, where capture is not behind a queue.
	 */
	unstored_days?: number | null;
	/**
	 * Days a salted hash of an erased person's ids is kept after their erasure
	 * is done, so that a restore of an older copy of the data can be undone
	 * for them (`tombstoneDays` in @plovent/person): the tables' week of
	 * snapshots, the backup's days where the deployment keeps one, and a day.
	 * Null, or left out, where nothing queues erasures.
	 */
	tombstone_days?: number | null;
	/**
	 * Days at most what the deployment was to send on of an event, and could
	 * not, is kept to be sent again: in the destinations queue, its
	 * dead-letter queue, and then kept dead `DEAD_LETTER_DAYS` (API.md §5.25).
	 * Null, or left out, without the queue.
	 */
	undelivered_days?: number | null;
	/** Where the data is kept, in words: `DATA_LOCATION`; null where not said. */
	location: string | null;
	/** Who runs the site, from the deployment's config (`PRIVACY_CONTROLLER`, or the project's in `PROJECTS`); null where not said. */
	controller: string | null;
	/** How to reach them, from the deployment's config (`PRIVACY_CONTACT`, or the project's); null where not said. */
	contact: string | null;
}

/** A deployment that says nothing: none of its switches on, none of its objects bound. */
export const NO_PRIVACY_FACTS: PrivacyFacts = {
	recordings: null,
	heatmaps: false,
	dead_clicks: false,
	cookieless: false,
	events_retention_days: null,
	heatmaps_retention_days: 90,
	location: null,
	controller: null,
	contact: null,
};

export interface PrivacyInput {
	project: { id: string; name: string; token: string };
	settings: ProjectSettings;
	facts: PrivacyFacts;
	/** Which of the products that collect are offered and bound. */
	offered: { errors: boolean; surveys: boolean };
	/** The names of the destinations events are sent on to. */
	destinations: string[];
	/**
	 * The templates of the project's running ad conversions destinations
	 * (`adPartnerTemplatesOf`), each a platform the notice names as a
	 * recipient, with what it is sent and when; none where left out.
	 */
	advertising?: string[];
	/**
	 * Whether a running router carries a cookieless visitor's route in the
	 * site's own links' `plv_rt` (§5.62, `cookieless: "links"`), which the
	 * notice then says; none where absent.
	 */
	routeLinks?: boolean;
	/**
	 * Whether the project keeps a campaign link (§5.71), archived or not:
	 * the notice then says a followed link is counted, and names `plv_l`.
	 */
	links?: boolean;
}

export interface PrivacySection {
	id: string;
	heading: string;
	/** Markdown: a paragraph, or a list, one `- ` item a line. */
	paragraphs: string[];
}

export interface PrivacyNotice {
	title: string;
	project: { id: string; name: string };
	sections: PrivacySection[];
	facts: {
		collected: string[];
		consent: {
			required_in: "default" | "everywhere" | "nowhere" | string[];
			countries: string[];
			unknown_country_required: boolean;
			before_consent: "cookieless" | "nothing";
			/** After the visitor's own no: nothing. */
			after_no: "nothing";
			/** Whether the pages the site's server serves are counted as plain numbers, for everyone. */
			pages_served: boolean;
			/**
			 * With the browser's Global Privacy Control: never asked, and counted as
			 * before a yes; nothing where nothing is; or, where the project takes
			 * it as a no (`consent_privacy_signal: "refuse"`), nothing where the
			 * visitor would be asked, and counted as before a yes elsewhere.
			 */
			privacy_signal: "cookieless" | "nothing" | "nothing_where_asked";
			/**
			 * How a visitor who must be asked is counted before they answer (§5.46,
			 * `consent_before_answer`): `hash`, as PostHog's cookieless mode
			 * counts everyone, the three country lists below then empty; or
			 * `by_country`, as they say.
			 */
			before_answer: "hash" | "by_country";
			/** Where counting without cookies is itself contested, and how visits there are counted before a yes. */
			strict_countries: string[];
			strict_counting: "pages" | "none";
			/**
			 * How a visitor is counted before a yes where they are asked (§5.46,
			 * `countingFor`): by the daily hash, the address cut, in
			 * `hash_countries`; by the count cookie in `cookie_countries`; and
			 * page by page anywhere else they are asked, a visitor whose
			 * country cannot be told among them.
			 */
			hash_countries: string[];
			cookie_countries: string[];
		};
		cookie: {
			name: string;
			max_age_days: number;
			same_site: "Lax";
			secure: "on https pages";
			domain: "the site and its subdomains";
			set: "after consent where it is asked" | "on the first page view";
		};
		/**
		 * The session cookie a test keeps a visit's version in before an answer
		 * (§5.46, `visits`), where the project keeps visits; null where none.
		 */
		visit_cookie: {
			name: string;
			countries: string[];
			holds: "each running test's id and the version shown, nothing else";
			lasts: "the browser session";
			domain: "the page's host";
			set: "before an answer, while a test runs; deleted at a no";
		} | null;
		/**
		 * The session cookie a visit is counted by before an answer, in place
		 * of the daily hash (§5.46, `consent_cookie_countries`); null where none.
		 */
		count_cookie: {
			name: string;
			countries: string[];
			holds: "a random id, nothing else";
			lasts: "the browser session";
			domain: "the page's host";
			set: "before an answer, once the deployment says it counts the visitor: no id is made or sent before it says so; deleted at a no, and at a yes";
		} | null;
		/**
		 * The page address's parameter a running router carries a visit's
		 * route in before an answer (§5.62, `cookieless: "links"`); null where
		 * none does. Nothing of it is stored on the device.
		 */
		route_parameter: {
			name: "plv_rt";
			holds: "each running router's id, the ad's route and the version shown, nothing else";
			lives: "the page address alone, on the site's own links";
			set: "before an answer, while a router runs; dropped at an answer";
		} | null;
		/**
		 * The landing address's parameter a campaign link names itself in, and
		 * what a followed link is counted as (§5.71); null where the project
		 * keeps no link.
		 */
		link_parameter: {
			name: "plv_l";
			holds: "the link's key, nothing else";
			lives: "the landing page's address alone";
			click: "the link, the site it was followed from, the country and the time, of no visitor";
		} | null;
		consent_cookie: {
			name: string;
			max_age_days: number;
			same_site: "Lax";
			secure: "on https pages";
			domain: "the site and its subdomains";
			holds: "the answer, 1 for yes and 0 for no";
			set: "once the visitor answers";
		};
		cookieless: { mode: "stateful" | "stateless"; salt_deleted_after_hours: number } | null;
		retention: Array<{ data: string; days: number | null }>;
		/**
		 * Days, about, from an erasure to the person's rows leaving storage, and
		 * the deployment's backup where it keeps one; null where it keeps none.
		 */
		erasure: {
			storage_days: number;
			backup_days: number | null;
			/** Days a salted hash of the erased ids is kept after, to undo a restore by; null where none is. */
			tombstone_days: number | null;
		};
		processor: { name: "Cloudflare, Inc."; location: string | null };
		destinations: string[];
		/**
		 * The ad platforms the site measures its ads with, by name; where any
		 * is, visitors are asked about advertising apart, and their answer
		 * kept in a cookie of its own, `<the consent cookie>_ads`.
		 */
		advertising_partners: string[];
		/**
		 * Where the question about advertising is an opt-out, asked ticked and
		 * sent unless refused (`AD_OPT_OUT_COUNTRIES`: Switzerland), among the
		 * countries the visitor is asked in; empty where the site has no partner.
		 */
		advertising_opt_out_countries: string[];
		/** Who runs the site and how to reach them: the project's settings, else the deployment's config. */
		controller: {
			name: string | null;
			contact: string | null;
			contact_kind: "email" | "url" | null;
		};
		/** The settings the notice lacks, which the site should set: `privacy_controller`, `privacy_contact`. */
		missing: Array<"privacy_controller" | "privacy_contact">;
	};
}

/** Recordings' retention in days. */
const RETENTION_DAYS: Record<RecordingRetention, number> = {
	"30d": 30,
	"90d": 90,
	"1y": 365,
	"5y": 1825,
};

/**
 * Days from an erasure to its person's rows leaving the tables' bucket: the
 * daily job's day, and the week of the tables' history the files from before
 * its rewrite are kept.
 */
const ERASED_FROM_STORAGE_DAYS = 8;

/** A salt's window, from its UTC day's start to its deletion: 14 + 24 + 12 + 72 hours (`saltWindow`). */
const SALT_HOURS_AFTER_DAY_START = 108;

const MODE_NAMES: Record<Exclude<CookielessMode, 0>, "stateless" | "stateful"> = {
	1: "stateless",
	2: "stateful",
};

/** Countries, as a sentence lists their codes: `BR`, `CA` and `MX`. */
function listed(codes: readonly string[]): string {
	return inWords(codes.map((code) => `\`${code}\``));
}

/** Things, as a sentence lists them: `a`, `b` and `c`. */
function inWords(things: readonly string[]): string {
	return things.length <= 1
		? (things[0] ?? "none")
		: `${things.slice(0, -1).join(", ")} and ${things.at(-1)}`;
}

/**
 * What each ad platform is sent of a conversion, by its template, as its
 * sender builds it (`@plovent/destinations`' conversions): what names the
 * visitor goes only with their yes to advertising, or where they need not
 * be asked; where they are asked, nothing at all goes before that yes
 * (`consentOf` in `@plovent/destinations`).
 */
const AD_PARTNER_SENT: Readonly<Record<string, { always: string; named: string }>> = {
	"template-google-conversions": {
		always: "the conversion, its time and value, and the Google ad click it came from",
		named:
			"your email address and phone number, and your name with your postal code and country, each name and contact hashed first",
	},
	"template-meta-conversions": {
		always: "the conversion, its time and value, the page, and Meta's click id and browser cookie",
		named:
			"your email address, phone number, name, city, postal code and country, hashed first, an id for you, hashed, where you signed in, and your connection's address and browser",
	},
	"template-microsoft-conversions": {
		always: "the conversion, its time and value, the page, and the Microsoft ad click it came from",
		named:
			"your email address and phone number, hashed first, an id for you, hashed, where you signed in, and your connection's address and browser",
	},
	"template-openai-conversions": {
		always: "the conversion, its time and value, the page, and the ChatGPT ad click it came from",
		named:
			"your email address, phone number and name, hashed first, your country, an id for you, hashed, where you signed in, and your connection's address and browser",
	},
};

/** A contact as the notice's Markdown links it: an address to write to, or a page. */
function contactLink(contact: string, kind: "email" | "url"): string {
	return `[${contact}](${kind === "email" ? `mailto:${contact}` : contact})`;
}

/** The notice, from what the project and the deployment do. */
export function privacyNotice(input: PrivacyInput): PrivacyNotice {
	const { settings, facts, offered } = input;
	const cookieName = `plovent_${input.project.token.replace(/\+/g, "PL").replace(/\//g, "SL").replace(/=/g, "EQ")}`;
	const answerCookie = `__ph_opt_in_out_${input.project.token}`;
	// Who runs the site: the project's settings, else the deployment's config.
	const controller = settings.privacy_controller ?? facts.controller;
	const contact = settings.privacy_contact ?? facts.contact;
	const contactKind = contact ? privacyContactKind(contact) : null;
	const reach = contact && contactKind ? contactLink(contact, contactKind) : null;
	const site = controller ? `**${controller}**` : "the site";
	const mode = facts.cookieless ? settings.cookieless_server_hash_mode : 0;
	const required = settings.consent_required;
	const requiredIn =
		required === true
			? "everywhere"
			: required === false
				? "nowhere"
				: required === null
					? "default"
					: required;
	const countries = typeof required === "boolean" ? [] : (required ?? [...CONSENT_COUNTRIES]);
	const unknownAsked =
		required === true
			? true
			: required === false
				? false
				: settings.consent_required_unknown_country;
	// Whether a visitor not yet asked is counted by their country's regulators' reading, or, the
	// default, as PostHog's cookieless mode counts everyone (§5.46, `consent_before_answer`): no
	// country is then read strictly, hashed apart or counted by a cookie, and nothing is cut.
	const byCountry = settings.consent_before_answer === "by_country";
	const strictCountries = byCountry
		? (settings.consent_strict_countries ?? [...STRICT_COUNTRIES])
		: [];
	const strictCounting = settings.consent_strict_counting;
	// A router carrying a visit's route in the site's own links before a yes (§5.62): only where
	// someone is asked, and visits are counted without cookies.
	const routeLinks = input.routeLinks === true && mode !== 0 && requiredIn !== "nowhere";
	// Where a test keeps a visit's variant before a yes (§5.46, `visits`): never a strict country,
	// and only where visits are counted without cookies and someone is asked.
	const visitCookie = `plovent_visit_${input.project.token.replace(/\+/g, "PL").replace(/\//g, "SL").replace(/=/g, "EQ")}`;
	const visitCountries =
		mode === 0 || requiredIn === "nowhere"
			? []
			: (settings.consent_visit_countries ?? [...VISIT_COUNTRIES]).filter(
					(code) => !strictCountries.includes(code),
				);
	// How a visit is counted before a yes where the visitor is asked (§5.46, `countingFor`): by the
	// daily hash, the address cut, where the regulator accepts it; by the count cookie where the law
	// exempts a first-party analytics cookie; page by page anywhere else. Asked nowhere, by the hash.
	const askedIn = (code: string) =>
		requiredIn === "everywhere" || (requiredIn !== "nowhere" && countries.includes(code));
	const hashCountries =
		mode === 0 || !byCountry
			? []
			: (settings.consent_hash_countries ?? [...HASH_COUNTRIES]).filter(
					(code) => askedIn(code) && !strictCountries.includes(code),
				);
	const cookieCountries =
		mode === 0 || !byCountry
			? []
			: (settings.consent_cookie_countries ?? [...COOKIE_COUNTRIES]).filter(
					(code) =>
						askedIn(code) && !strictCountries.includes(code) && !hashCountries.includes(code),
				);
	const countCookie = `plovent_count_${input.project.token.replace(/\+/g, "PL").replace(/\//g, "SL").replace(/=/g, "EQ")}`;
	const masking = settings.session_recording_masking_config;
	const recordings = facts.recordings;
	// The ad platforms the site measures its ads with.
	const partners = (input.advertising ?? []).filter((template) => AD_PARTNERS[template]);
	const partnerNames = partners.map((template) => AD_PARTNERS[template] as string);

	// What is collected.
	const collected: string[] = ["pageviews", "location"];
	const what = [
		"- **Pages you view**: each page's address and the page you came from, when you viewed it, and your browser, operating system, device type, screen size, language and time zone.",
		facts.cookieless
			? "- **Your approximate location**: country, region and city, which Cloudflare reads from your connection's address; for a visit counted without cookies, the country alone. The address itself is not stored."
			: "- **Your approximate location**: country, region and city, which Cloudflare reads from your connection's address. The address itself is not stored.",
	];
	if (!settings.autocapture_opt_out) {
		collected.push("clicks");
		what.push(
			"- **What you click**: the element, such as a button or a link, and its text; never what you type into a field.",
		);
	}
	if (facts.dead_clicks) {
		collected.push("dead_clicks");
		what.push(
			"- **Clicks that change nothing** on the page, to find what looks clickable and is not.",
		);
	}
	if (facts.heatmaps) {
		collected.push("heatmaps");
		what.push(
			"- **Where you point, click and scroll** on a page, as positions, for heatmaps of the page.",
		);
	}
	if (recordings) {
		collected.push("recordings");
		const masked =
			masking?.maskAllInputs === false
				? "What you type into fields is recorded, but for passwords."
				: "What you type into fields is masked, never recorded.";
		const text = masking?.maskTextSelector
			? ` Text matching \`${masking.maskTextSelector}\` is masked.`
			: "";
		const blocked = masking?.blockSelector
			? ` What matches \`${masking.blockSelector}\` is left out.`
			: "";
		const extras = [
			recordings.console_logs ? "the page's console messages" : null,
			settings.capture_performance_opt_in ? "the timing of the page's network requests" : null,
		].filter((part): part is string => part !== null);
		what.push(
			`- **Recordings of your visit**: what changes on the page, and how you move the pointer, click and scroll, played back as a video${extras.length > 0 ? `, with ${extras.join(" and ")}` : ""}. ${masked}${text}${blocked}`,
		);
	}
	if (offered.errors && settings.autocapture_exceptions_opt_in) {
		collected.push("errors");
		what.push("- **Errors the page runs into**: their message, and where in the site's code.");
	}
	if (offered.surveys && settings.surveys_opt_in) {
		collected.push("surveys");
		what.push("- **Your answers to a survey**, where you choose to answer one.");
	}
	what.push(
		"If you sign in, the site may link what is collected to your account, with what it knows of you.",
	);

	// Consent, and counting before it.
	const where =
		requiredIn === "everywhere"
			? "Every visitor is asked before anything is stored on their device."
			: requiredIn === "nowhere"
				? "Visitors are not asked before analytics starts: you can opt out at any time, and nothing is collected after."
				: requiredIn === "default"
					? "Visitors from the EU, the EEA, the UK and Switzerland are asked before anything is stored on their device. Elsewhere, analytics starts at once, and you can opt out at any time."
					: `Visitors from ${listed(countries)} are asked before anything is stored on their device. Elsewhere, analytics starts at once, and you can opt out at any time.`;
	const unknown =
		requiredIn === "default" || Array.isArray(requiredIn)
			? unknownAsked
				? " A visitor whose country cannot be told is asked."
				: " A visitor whose country cannot be told is not asked."
			: "";
	const refusesSignal = settings.consent_privacy_signal === "refuse";
	const signal = refusesSignal
		? "If your browser sends Global Privacy Control, you are not asked and nothing is stored on your device: where you would be asked, it is taken as declining, and nothing is collected; elsewhere, your visits are counted without cookies."
		: "If your browser sends Global Privacy Control, you are not asked and nothing is stored on your device, and your visits are counted without cookies, as before you agree.";
	const before =
		mode === 0
			? "Until you agree, nothing is collected. If you decline, nothing is collected either."
			: `Until you agree, your visits are counted without your being told apart from anyone else for longer than a day, as the next section says${cookieCountries.length > 0 || visitCountries.length > 0 ? `, with nothing stored on your device but for the session cookies below, in ${listed([...new Set([...cookieCountries, ...visitCountries])])}` : ", with nothing stored on your device"}. If you decline, nothing more is collected. ${signal}`;
	// A campaign link followed (§5.71): counted at the redirect, of no one, whatever the answer.
	const links = input.links === true;
	if (links) collected.push("link_clicks");
	const cutBefore = byCountry && mode !== 0 && requiredIn !== "nowhere";
	const linkClicks = `${requiredIn === "nowhere" ? "When" : "Whatever you answer, when"} you follow one of the site's own short links, that it was followed is counted, as a plain number: which link, the site you followed it from, the country your connection is in, and when. Nothing that tells you apart is kept with it: no id, no address and nothing about your browser or device. The page the link leads to carries the link's name in its address, as **\`plv_l\`**: it says which link brought you and nothing about you, nothing of it is stored on your device, and it is kept only as part of that page's address, where the page view itself is kept${cutBefore ? "; before you agree, where you are asked, it is cut from the address with the rest of what follows the page's path" : ""}.`;
	const consent: PrivacySection = {
		id: "consent",
		heading: "Consent",
		paragraphs: [
			`${where}${unknown}`,
			before,
			"Your answer is kept in a cookie of its own, so that you are not asked again.",
			...(facts.pages_served
				? [
						"Whatever you answer, the pages the site sends you are counted, by its own server or by Cloudflare, which serves it, as plain numbers by page, day and country, so that the site knows how many pages it served. A page you ask for that is not found is counted the same way, by its own server, with where the link to it was: the site's own page, or the other site's name, never its whole address. Nothing that tells you apart is kept with them: no id, no address and nothing about your browser or device.",
					]
				: []),
			...(links ? [linkClicks] : []),
		],
	};

	const cookie: PrivacySection = {
		id: "cookie",
		heading: "The cookies",
		paragraphs: [
			`${partners.length > 0 ? "Three" : "Two"} first-party cookies, each lasting a year, \`SameSite=Lax\` and \`Secure\` on HTTPS pages, and shared with the site's subdomains:`,
			[
				`- **\`${cookieName}\`** holds a random id for your browser and your current session. ${
					requiredIn === "nowhere"
						? "It is set on your first page view, and deleted if you opt out."
						: "Where you are asked, it is set only after you agree, and deleted if you opt out."
				}${
					mode === 0
						? ""
						: " If you agree during a visit counted without cookies, it also keeps that visit's daily id, sealed so that only the site's analytics can read it, so that any version of the site you were being shown in a test stays the same."
				} The site keeps the same in your browser's local storage, and your tab's own ids in its session storage, and removes them if you opt out.`,
				`- **\`${answerCookie}\`** holds your answer, \`1\` for yes and \`0\` for no, and nothing else. It is set once you answer, so that you are not asked again.`,
				...(partners.length > 0
					? [
							`- **\`${answerCookie}_ads\`** holds your answer about sharing with the site's advertising partners, below, \`1\` or \`0\`, and nothing else, set once you give it.`,
						]
					: []),
			].join("\n"),
			...(cookieCountries.length > 0
				? [
						`In ${listed(cookieCountries)}, one more cookie is kept before you answer, as the law there allows for the site's own statistics: **\`${countCookie}\`**, which holds a random id and nothing else, so that the pages you view in one visit are counted as one visitor's. It holds nothing about you, your connection or your browser, is never shared with anyone, is read only to count visits in total, and is deleted when you close your browser. No id is made, kept or sent before the site has said that you are counted this way: the page waits for that word, a few seconds at most, before it sends anything, so that your first page is counted with the rest of your visit, and where you are not counted this way there is none. Declining, now or at any time from the site's privacy choices, deletes it, as does agreeing, after which the site's own cookie, above, takes its place.`,
					]
				: []),
			...(routeLinks
				? [
						"While the site shows visitors from an ad the version of its pages made for that ad, and you have not answered, which ad brought you is carried from page to page in the address of the site's own links, as **`plv_rt`**: it holds only which version you were shown and the part of the ad campaign it was made for, nothing about you, your connection or your browser, and nothing of it is stored on your device. It goes only to the site's own pages, is left out of what the site's analytics keep of the page's address, and is no longer added once you answer.",
					]
				: []),
			...(visitCountries.length > 0
				? [
						`In ${listed(visitCountries)}, while the site tests versions of its pages, one more cookie is kept before you answer, as the law there allows for statistics on how a site is used: **\`${visitCookie}\`**, which holds only which test is running and which version of the page you were shown, so that it stays the same while you browse. It holds no id for you or your browser, is never shared with anyone, is read only to show you that version and count the test's results in total, and is deleted when you close your browser. Declining cookies, now or at any time from the site's privacy choices, deletes it, and nothing like it is kept after. Elsewhere, nothing is kept before you agree, and you are shown the site's usual version.`,
					]
				: []),
		],
	};

	const cookieless: PrivacySection | null =
		mode === 0
			? null
			: {
					id: "cookieless",
					heading: "Counting without cookies",
					paragraphs: (byCountry
						? [
								requiredIn === "nowhere"
									? "Before you agree, a visit is counted under a daily id instead: a one-way hash of your connection's address, your browser's user agent and the site's domain, keyed with a random salt that is new every day. The address and the user agent are used for the hash and never stored."
									: `Where you are not asked, a visit before you agree is counted under a daily id instead: a one-way hash of your connection's address, your browser's user agent and the site's domain, keyed with a random salt that is new every day. The address and the user agent are used for the hash and never stored.${hashCountries.length > 0 ? ` In ${listed(hashCountries)}, where you are asked, your visits are counted the same way, but for the last part of your address, which is dropped before the hash is made, so that everyone on your network counts as one visitor.` : ""}`,
								`${mode === 2 ? "A visit ends after 30 minutes without activity. " : "All of a day's visits count as one. "}Each day's salt is deleted once that day has ended everywhere in the world and three days have passed, after which the id cannot be traced back to an address. The next day, you are counted as someone new.`,
								cookieCountries.length > 0
									? `In ${listed(cookieCountries)}, no hash of your address or browser is made before you agree: your visit is counted by the random id of the session cookie described above, keyed with the same daily salt, so that it cannot be told apart from anyone else's the next day either. Without that cookie, each page is counted on its own.`
									: null,
								requiredIn === "nowhere"
									? null
									: `${hashCountries.length > 0 || cookieCountries.length > 0 ? "Anywhere else you are asked" : "Where you are asked"}, a visitor whose country cannot be told among them, visits before you agree are counted page by page, with no daily id and nothing stored on your device, so that no visitor is made of them; the site's server reads your browser's name from the request only to name it in those counts.`,
								"Where you are asked, what is kept of a visit before you agree is cut to what counting needs: the page's address without its query, the site you came from without the rest of its address, no campaign or search terms, and nothing read from your device, such as its screen size, language or time zone.",
								strictCountries.length === 0
									? null
									: strictCounting === "none"
										? `In ${listed(strictCountries)}, nothing is counted until you agree.`
										: `In ${listed(strictCountries)}, visits before you agree are counted page by page too.`,
							]
						: [
								"Before you agree, wherever you are, a visit is counted under a daily id instead: a one-way hash of your connection's address, your browser's user agent and the site's domain, keyed with a random salt that is new every day. The address and the user agent are used for the hash and never stored.",
								`${mode === 2 ? "A visit ends after 30 minutes without activity. " : "All of a day's visits count as one. "}Each day's salt is deleted once that day has ended everywhere in the world and three days have passed, after which the id cannot be traced back to an address. The next day, you are counted as someone new.`,
								"What is kept of such a visit is what is kept of any other, but for an id of your own: the address of each page you view, whole, with any campaign tags and ad click ids it carries; the page you came from; and what your browser says of itself, such as its screen size, language and time zone. Nothing is stored on your device to count it.",
							]
					).filter((paragraph): paragraph is string => paragraph !== null),
				};

	// How long it is kept: as the daily job and R2's lifecycle delete it (API.md §3.10, §5.8).
	const eventsDays = facts.events_retention_days;
	const retention: Array<{ data: string; days: number | null }> = [
		{ data: "events", days: eventsDays },
		{ data: "people", days: null },
	];
	const kept = [
		eventsDays === null
			? "- **What you do on the site, as events**: until the site deletes it, or you ask for yours to be erased."
			: `- **What you do on the site, as events**: ${eventsDays} days. Once ${eventsDays} whole days have passed since the day an event arrived, in UTC, a daily job deletes it, and the counts and summaries made from it; sooner if you ask for yours to be erased.`,
		"- **The profile built from them**, the properties the site gave you and the ids you were known by: until the site deletes it, or you ask for it to be erased.",
	];
	if (recordings) {
		const days = RETENTION_DAYS[recordings.retention];
		retention.push({ data: "recordings", days });
		kept.push(
			`- **Recordings**: ${days} days. A recording leaves every list once ${days} days have passed since the start of the day it began, in UTC. What it recorded is deleted ${days} days after it was stored, and what was kept to find it — its summary${recordings.console_logs ? " and its console messages" : ""} — by a daily job once ${days} whole days have passed since the day it arrived.`,
		);
	}
	if (facts.heatmaps) {
		const days = facts.heatmaps_retention_days;
		retention.push({ data: "heatmaps", days });
		kept.push(
			`- **Where you pointed, clicked and scrolled**: ${days} days. Once ${days} whole days have passed since the day it arrived, in UTC, a daily job deletes it.`,
		);
	}
	if (mode !== 0) {
		retention.push({ data: "cookieless_salts", days: SALT_HOURS_AFTER_DAY_START / 24 });
		kept.push(
			"- **The daily salts behind counting without cookies**: four and a half days from the start of their day, in UTC.",
		);
	}
	const unstoredDays = facts.unstored_days ?? null;
	if (unstoredDays !== null) {
		retention.push({ data: "unstored_events", days: unstoredDays });
		kept.push(
			`- **Events the site could not store when they arrived**: tried again for up to ${unstoredDays} days, and kept until then as they were sent, with your connection's address and your browser's user agent; then deleted, stored or not.`,
		);
	}
	// Only where there is somewhere they are sent on to: nothing of a visitor's waits otherwise.
	const undeliveredDays = input.destinations.length > 0 ? (facts.undelivered_days ?? null) : null;
	if (undeliveredDays !== null) {
		retention.push({ data: "undelivered_events", days: undeliveredDays });
		kept.push(
			`- **Events the site could not send on when they were stored**: tried again for up to ${undeliveredDays} days, and kept until then as they were to be sent; then deleted, sent or not.`,
		);
	}

	const processor: PrivacySection = {
		id: "processor",
		heading: "Who processes it, and where",
		paragraphs: [
			`The site runs its analytics in its own Cloudflare account, with Plovent: Cloudflare, Inc. processes the data on the site's behalf, as its processor. ${
				facts.location
					? `It is kept in ${facts.location}, in Cloudflare R2 and Durable Objects.`
					: "It is kept in Cloudflare R2 and Durable Objects, where the site placed them."
			}`,
			input.destinations.length > 0
				? `It is also sent on to ${input.destinations.map((name) => `**${plain(name)}**`).join(", ")}, as the site has set up.`
				: "No one else receives it.",
		],
	};

	// Where consent to advertising is an opt-out (§5.63, `AD_OPT_OUT_COUNTRIES`: Switzerland), among
	// the countries where the visitor is asked at all.
	const adOptOutCountries = AD_OPT_OUT_COUNTRIES.filter(askedIn);
	const advertising: PrivacySection | null =
		partners.length === 0
			? null
			: {
					id: "advertising",
					heading: "Advertising partners",
					paragraphs: [
						`The site measures its ads with ${inWords(partnerNames.map((name) => `**${name}**`))}: when you do something on the site its ads are meant to lead to, such as buying or signing up, that is sent to them, so that they can tell which ads worked.`,
						partners
							.map((template) => {
								const sent = AD_PARTNER_SENT[template];
								const name = AD_PARTNERS[template] as string;
								return sent
									? `- **${name}**: ${sent.always}; and, where the site has them, ${sent.named}.`
									: `- **${name}**: the conversion, its time and value.`;
							})
							.join("\n"),
						requiredIn === "nowhere"
							? "You can say no to it in the site's privacy choices, apart from analytics: from then on, nothing of yours is sent to them."
							: [
									"Where you are asked for consent, you are asked about this apart, unticked until you tick it, and nothing is sent to them before your yes to it.",
									"A no to it, or declining cookies, sends nothing of yours to them, and visits counted without cookies are never sent.",
									adOptOutCountries.length > 0
										? `In ${inWords(adOptOutCountries.map((code) => (code === "CH" ? "Switzerland" : `\`${code}\``)))}, where the law asks only that you can refuse it, the question is ticked, and once you accept cookies it is sent unless you untick it or say no to it in the site's privacy choices.`
										: null,
									requiredIn === "everywhere"
										? null
										: "Elsewhere, it is sent unless you say no to it in the site's privacy choices.",
								]
									.filter((sentence): sentence is string => sentence !== null)
									.join(" "),
						"Your last answer about this is kept with your profile, where the site keeps one of you, so that what the site's own servers report of you later, an order for instance, follows it too.",
					],
				};

	const owner: PrivacySection | null =
		controller || reach
			? {
					id: "controller",
					heading: "Who runs this site",
					paragraphs: [
						[
							controller
								? `${site} runs this site, and decides what is collected and why: it is the controller of your data.`
								: null,
							reach
								? `Reach ${controller ? "them" : "whoever runs it"} about your data, or to use your rights to it, at ${reach}.`
								: null,
						]
							.filter((sentence): sentence is string => sentence !== null)
							.join(" "),
					],
				}
			: null;

	// What an erasure reaches, of what this project keeps; and when it has left
	// storage, the backup's copies, where the deployment keeps one, after the rest.
	const yours = [
		"your profile",
		"events",
		...(recordings ? ["recordings"] : []),
		...(facts.heatmaps ? ["heatmap points"] : []),
	];
	const backupDays = facts.backup_retention_days ?? null;
	const tombstoneDays = facts.tombstone_days ?? null;
	const erasure: PrivacySection = {
		id: "erasure",
		heading: "Erasure",
		paragraphs: [
			`Ask ${site} to erase what it has of you${reach ? `, at ${reach}` : ""}. It erases you by any id it knows you by, with every visit merged into you: ${yours.slice(0, -1).join(", ")} and ${yours.at(-1)} leave every report at once, and storage within about ${ERASED_FROM_STORAGE_DAYS} days${
				backupDays === null
					? ""
					: `; the backup copies the site keeps of its data, within about ${ERASED_FROM_STORAGE_DAYS + backupDays + 1} days`
			}.`,
			...(unstoredDays === null
				? []
				: [
						`An event of yours the site had been sent and not yet stored is dropped rather than stored; what was kept of it to be tried again is deleted within ${unstoredDays} days.`,
					]),
			...(tombstoneDays === null
				? []
				: [
						`So that restoring an older copy of the site's data cannot bring yours back, a scrambled form of the ids you were erased by is kept for ${tombstoneDays} days after the erasure, and then deleted: a one-way hash, mixed with a secret only this site's analytics holds, which cannot be turned back into an id and is used for nothing else.`,
					]),
			...(mode === 0
				? []
				: [
						"Visits counted without cookies carry no id that leads to you once their day's salt is deleted, so there is nothing to find of them to erase.",
					]),
		],
	};

	const sections: PrivacySection[] = [
		...(owner ? [owner] : []),
		{
			id: "collected",
			heading: "What is collected",
			paragraphs: [what.slice(0, -1).join("\n"), what.at(-1) as string],
		},
		consent,
		cookie,
		...(cookieless ? [cookieless] : []),
		{ id: "retention", heading: "How long it is kept", paragraphs: [kept.join("\n")] },
		processor,
		...(advertising ? [advertising] : []),
		erasure,
	];

	return {
		title: "How this site measures its use",
		project: { id: input.project.id, name: input.project.name },
		sections,
		facts: {
			collected,
			consent: {
				required_in: requiredIn,
				countries,
				unknown_country_required: unknownAsked,
				before_consent: mode === 0 ? "nothing" : "cookieless",
				after_no: "nothing",
				pages_served: facts.pages_served === true,
				privacy_signal:
					mode === 0 ? "nothing" : refusesSignal ? "nothing_where_asked" : "cookieless",
				before_answer: byCountry ? "by_country" : "hash",
				strict_countries: strictCountries,
				strict_counting: strictCounting,
				hash_countries: hashCountries,
				cookie_countries: cookieCountries,
			},
			cookie: {
				name: cookieName,
				max_age_days: 365,
				same_site: "Lax",
				secure: "on https pages",
				domain: "the site and its subdomains",
				set:
					requiredIn === "nowhere" ? "on the first page view" : "after consent where it is asked",
			},
			visit_cookie:
				visitCountries.length > 0
					? {
							name: visitCookie,
							countries: visitCountries,
							holds: "each running test's id and the version shown, nothing else",
							lasts: "the browser session",
							domain: "the page's host",
							set: "before an answer, while a test runs; deleted at a no",
						}
					: null,
			link_parameter: links
				? {
						name: "plv_l",
						holds: "the link's key, nothing else",
						lives: "the landing page's address alone",
						click:
							"the link, the site it was followed from, the country and the time, of no visitor",
					}
				: null,
			route_parameter: routeLinks
				? {
						name: "plv_rt",
						holds: "each running router's id, the ad's route and the version shown, nothing else",
						lives: "the page address alone, on the site's own links",
						set: "before an answer, while a router runs; dropped at an answer",
					}
				: null,
			count_cookie:
				cookieCountries.length > 0
					? {
							name: countCookie,
							countries: cookieCountries,
							holds: "a random id, nothing else",
							lasts: "the browser session",
							domain: "the page's host",
							set: "before an answer, once the deployment says it counts the visitor: no id is made or sent before it says so; deleted at a no, and at a yes",
						}
					: null,
			consent_cookie: {
				name: answerCookie,
				max_age_days: 365,
				same_site: "Lax",
				secure: "on https pages",
				domain: "the site and its subdomains",
				holds: "the answer, 1 for yes and 0 for no",
				set: "once the visitor answers",
			},
			cookieless:
				mode === 0
					? null
					: { mode: MODE_NAMES[mode], salt_deleted_after_hours: SALT_HOURS_AFTER_DAY_START },
			retention,
			erasure: {
				storage_days: ERASED_FROM_STORAGE_DAYS,
				backup_days: backupDays === null ? null : ERASED_FROM_STORAGE_DAYS + backupDays + 1,
				tombstone_days: tombstoneDays,
			},
			processor: { name: "Cloudflare, Inc.", location: facts.location },
			destinations: input.destinations,
			advertising_partners: partnerNames,
			advertising_opt_out_countries: partnerNames.length > 0 ? adOptOutCountries : [],
			controller: { name: controller, contact: reach ? contact : null, contact_kind: contactKind },
			missing: [
				...(controller ? [] : ["privacy_controller" as const]),
				...(reach ? [] : ["privacy_contact" as const]),
			],
		},
	};
}

/** The notice as Markdown. */
export function noticeMarkdown(notice: PrivacyNotice): string {
	const parts = [`# ${notice.title}`];
	for (const section of notice.sections) {
		parts.push(`## ${section.heading}`, ...section.paragraphs);
	}
	return `${parts.join("\n\n")}\n`;
}

const escape = (text: string) =>
	text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * A name someone else wrote, a destination's, as the notice's Markdown says
 * it in plain words: on one line, each character Markdown reads as markup
 * escaped with a backslash, so it makes no link, emphasis, code, HTML or
 * heading of its own, here or wherever the Markdown is rendered. Its
 * brackets, not its parentheses, which mean nothing without them; and the
 * `:` and `@` of an address and the dot of a `www.`, which GitHub's Markdown
 * links unasked. The notice is public, and whoever names a destination is
 * not whoever answers for the notice.
 */
const plain = (name: string) =>
	name
		.replace(/[\s\uE000\uE001]+/gu, " ")
		.trim()
		.replace(/[\\`*_[\]<>:@~|]/g, "\\$&")
		.replace(/\bwww\./giu, "www\\.");

/**
 * The notice's own Markdown, inline: `code`, **strong** and [links](…) to
 * an http(s) page or a mailto address, the rest escaped. A backslash before
 * punctuation says the character itself, as Markdown reads it (`plain`):
 * set aside while the markup is read, so what a name escaped makes none.
 */
function inline(text: string): string {
	const kept: string[] = [];
	return escape(text)
		.replace(/\\(&(?:amp|lt|gt|quot);|[!-/:-@[-`{-~])/g, (_, said: string) => {
			kept.push(said);
			return `\uE000${kept.length - 1}\uE001`;
		})
		.replace(/`([^`]+)`/g, "<code>$1</code>")
		.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
		.replace(/\[([^\]]+)\]\(((?:https?:\/\/|mailto:)[^)\s]+)\)/g, '<a href="$2">$1</a>')
		.replace(/\uE000(\d+)\uE001/g, (_, at: string) => kept[Number(at)] ?? "");
}

/** The notice as a page of HTML, standalone, to link to or to take the `<main>` of. */
export function noticeHtml(notice: PrivacyNotice): string {
	const body = notice.sections
		.map((section) => {
			const blocks = section.paragraphs.map((paragraph) =>
				paragraph.startsWith("- ")
					? `<ul>${paragraph
							.split("\n")
							.map((item) => `<li>${inline(item.replace(/^- /, ""))}</li>`)
							.join("")}</ul>`
					: `<p>${inline(paragraph)}</p>`,
			);
			return `<section id="${escape(section.id)}"><h2>${escape(section.heading)}</h2>${blocks.join("")}</section>`;
		})
		.join("");
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(notice.title)}</title><style>body{font:16px/1.6 system-ui,sans-serif;max-width:42rem;margin:2rem auto;padding:0 1rem;color:#222;background:#fff}code{font-size:.9em}@media (prefers-color-scheme:dark){body{color:#ddd;background:#111}}</style></head><body><main><h1>${escape(notice.title)}</h1>${body}</main></body></html>\n`;
}
