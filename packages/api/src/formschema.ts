/**
 * Forms (API.md §5.65): what their routes take and answer, for the OpenAPI
 * document. The routes read their bodies themselves (`forms.ts`); these say
 * the same in valibot's terms, for the document alone.
 */

import * as v from "valibot";
import { MAX_BLOCKS, MAX_OPTIONS, QUESTIONS, WORDS } from "./formlayout.ts";
import {
	DEFAULT_RETENTION_DAYS,
	DEFAULT_SPAM_RETENTION_DAYS,
	MAX_EXPORT,
	MAX_FIELDS,
	MAX_PAGE,
	MAX_RETENTION_DAYS,
} from "./forms.ts";
import type { OperationId } from "./operations.ts";

const describe = <T extends v.GenericSchema>(schema: T, text: string) =>
	v.pipe(schema, v.description(text));

const LayoutBlock = v.union([
	v.object({
		type: v.picklist(QUESTIONS),
		name: describe(v.string(), "The field it is kept as, each once"),
		label: v.string(),
		required: v.optional(describe(v.boolean(), "Asked for by the page: false unless said")),
		placeholder: v.optional(v.nullable(v.string())),
		help: v.optional(v.nullable(v.string())),
		options: v.optional(
			describe(
				v.nullable(v.array(v.string())),
				`What a \`select\`, \`radio\` or \`checkboxes\` is chosen from, at most ${MAX_OPTIONS}`,
			),
		),
	}),
	v.object({ type: v.picklist(WORDS), text: v.string() }),
]);

const FormLayout = describe(
	v.nullable(
		v.object({
			blocks: describe(
				v.array(LayoutBlock),
				`Its questions, and the words between them, in order: at most ${MAX_BLOCKS}`,
			),
			button: v.optional(describe(v.string(), "The words on its button: `Send` unless said")),
		}),
	),
	"How the form is drawn, as the Forms page builds it; null for one whose page is written by hand. Each question is one of `fields`, which are the layout's own where it is sent alone",
);

const FormFields = {
	layout: v.optional(FormLayout),
	success_message: v.optional(
		describe(
			v.nullable(v.string()),
			"Plain text on the built-in confirmation page. Blank or null uses the default.",
		),
	),
	name: v.optional(describe(v.string(), "What a person calls it: its id unless said")),
	enabled: v.optional(describe(v.boolean(), "Whether it takes submissions: true unless said")),
	turnstile: v.optional(
		describe(
			v.picklist(["auto", "required", "off"]),
			"Turnstile's verdict taken: `auto`, a refused token is spam, and a missing one once a token from the form's page has passed (`turnstile_seen_at`); `required`, a missing one, or one the site's Worker did not check, is spam from the first, an unsigned agent's too; `off`, a missing one is not",
		),
	),
	agents: v.optional(
		describe(
			v.picklist(["any", "signed", "off"]),
			"Who submits by `/_p/f/<id>/agent`: only an agent Cloudflare checked the Web Bot Auth signature of (`signed`, the default); any (`any`: one unsigned is kept and told to no destination, as anyone can claim to be one); or none",
		),
	),
	retention_days: v.optional(
		describe(
			v.number(),
			`Days a submission is kept: ${DEFAULT_RETENTION_DAYS} unless set, at most ${MAX_RETENTION_DAYS}`,
		),
	),
	spam_retention_days: v.optional(
		describe(v.number(), `Days spam is kept: ${DEFAULT_SPAM_RETENTION_DAYS} unless set`),
	),
	redirect: v.optional(
		describe(
			v.nullable(v.string()),
			"A path on the site such as `/thanks`. With no path, a form with a layout shows a confirmation and a hand-written form returns to its page.",
		),
	),
	fields: v.optional(
		describe(
			v.nullable(v.array(v.string())),
			`The fields kept, at most ${MAX_FIELDS}. Use null for any. A built form rejects unexpected nonempty answers. A hand-written form drops them.`,
		),
	),
	unredacted_fields: v.optional(
		describe(
			v.array(v.string()),
			"Fields the card number and SSN check leaves alone, where their names or values only look like one",
		),
	),
	sensitive: v.optional(
		describe(
			v.boolean(),
			"Whether it collects health, financial-account or children's data: `true` is refused",
		),
	),
};

const FormCreate = describe(
	v.object({
		id: describe(v.string(), "Lower-case letters, digits, `-` and `_`: its address, `/_p/f/<id>`"),
		...FormFields,
	}),
	"A form",
);

const FormChange = describe(v.object(FormFields), "What changes of a form");

const Form = describe(
	v.object({
		id: v.string(),
		name: v.string(),
		enabled: v.boolean(),
		action: describe(v.string(), "What the site's `<form action>` names: `/_p/f/<id>`"),
		agent_action: v.nullable(v.string()),
		turnstile: v.picklist(["auto", "required", "off"]),
		turnstile_seen_at: describe(
			v.nullable(v.string()),
			"When a Turnstile token from the form's page first passed: `auto` asks every submission for one since; null for none yet",
		),
		agents: v.picklist(["any", "signed", "off"]),
		retention_days: v.number(),
		spam_retention_days: v.number(),
		redirect: v.nullable(v.string()),
		success_message: v.nullable(v.string()),
		fields: v.nullable(v.array(v.string())),
		layout: FormLayout,
		unredacted_fields: v.array(v.string()),
		created_at: v.string(),
		created_by: v.string(),
		updated_at: v.string(),
		submissions: v.optional(v.object({ inbox: v.number(), spam: v.number(), agent: v.number() })),
	}),
	"A form, and how many submissions it keeps",
);

const Forms = describe(
	v.object({
		results: v.array(Form),
		encryption: describe(
			v.boolean(),
			"Whether ENCRYPTION_KEY is set: without it no form takes any submission",
		),
		email: describe(v.boolean(), "Whether the Email Service is set, for email destinations"),
	}),
	"The project's forms",
);

const Submission = describe(
	v.object({
		id: v.string(),
		form: v.string(),
		submitted_at: v.string(),
		expires_at: v.string(),
		spam: v.nullable(v.picklist(["honeypot", "turnstile", "content"])),
		agent: v.boolean(),
		distinct_id: v.nullable(v.string()),
		fields: v.array(v.string()),
		values: describe(
			v.nullable(v.record(v.string(), v.union([v.string(), v.array(v.string())]))),
			"What was written, opened: card numbers and SSNs `[redacted]`; null where it cannot be opened",
		),
		meta: v.record(v.string(), v.unknown()),
	}),
	"A submission",
);

const Submissions = describe(
	v.object({
		results: v.array(Submission),
		next: describe(v.nullable(v.string()), "The next page's `before`"),
	}),
	`Newest first, at most ${MAX_PAGE} a page`,
);

const SubmissionMark = describe(v.object({ spam: v.boolean() }), "Spam, or not");

const Erase = describe(v.object({ email: v.string() }), "The address whose submissions go");

const Erased = describe(v.object({ deleted_submissions: v.number() }), "How many submissions went");

const DestinationRequest = describe(
	v.object({
		type: v.picklist(["webhook", "slack", "discord", "teams", "email"]),
		webhook_url: v.optional(
			describe(v.string(), "Where a webhook, Slack, Discord or Teams channel's posts go"),
		),
		email_addresses: v.optional(describe(v.array(v.string()), "Confirmed addresses alone")),
	}),
	"Where a form's submissions are sent",
);

const Destinations = describe(
	v.object({
		results: v.array(
			v.object({
				id: v.string(),
				name: v.nullable(v.string()),
				enabled: v.boolean(),
				template_id: v.nullable(v.string()),
			}),
		),
	}),
	"A form's destinations",
);

const Address = describe(
	v.object({
		email: v.string(),
		verified: v.boolean(),
		verified_at: v.nullable(v.string()),
		created_at: v.string(),
		created_by: v.string(),
	}),
	"An address that may be emailed submissions, once confirmed",
);

export const COMPONENTS = {
	FormCreate,
	FormChange,
	Form,
	Forms,
	FormSubmission: Submission,
	FormSubmissions: Submissions,
	FormSubmissionMark: SubmissionMark,
	FormErase: Erase,
	FormErased: Erased,
	FormDestinationRequest: DestinationRequest,
	FormDestinations: Destinations,
	FormAddress: Address,
	FormAddresses: describe(v.object({ results: v.array(Address) }), "The addresses"),
	FormAddressRequest: describe(v.object({ email: v.string() }), "The address to confirm"),
};

type Name = keyof typeof COMPONENTS;
type Doc = Record<string, unknown>;

/** The helpers `openapi.ts` writes its operations with. */
export interface DocHelpers {
	answer: (description: string, name: Name) => Doc;
	body: (name: Name) => Doc;
	failures: (...statuses: number[]) => Doc;
	query: (name: string, description: string) => Doc;
	id: Doc;
}

type FormsOperation = Extract<
	OperationId,
	| "listForms"
	| "createForm"
	| "form"
	| "updateForm"
	| "deleteForm"
	| "listFormSubmissions"
	| "formSubmission"
	| "updateFormSubmission"
	| "deleteFormSubmission"
	| "exportFormSubmissions"
	| "eraseFormSubmissions"
	| "listFormDestinations"
	| "createFormDestination"
	| "deleteFormDestination"
	| "listFormAddresses"
	| "addFormAddress"
	| "removeFormAddress"
	| "formAddressPage"
	| "verifyFormAddress"
>;

const html = (description: string) => ({ description, content: { "text/html": {} } });

/** What each of the forms' operations does, takes and answers. */
export function formDocs(h: DocHelpers): Record<FormsOperation, Doc> {
	const { answer, body, failures, query, id } = h;
	const path = (name: string) => ({ name, in: "path", required: true, schema: { type: "string" } });
	return {
		listForms: {
			summary:
				"The site's forms (§5.65): each one's address, settings and counts, never what anyone wrote",
			responses: { "200": answer("The forms", "Forms"), ...failures(401, 403, 404) },
		},
		createForm: {
			summary:
				"A form, whose submissions the site posts to `/_p/f/<id>`: checked by the site's Worker, held to a rate, kept sealed in the account for 90 days unless set",
			requestBody: { required: true, ...body("FormCreate") },
			responses: { "201": answer("The form", "Form"), ...failures(400, 401, 403, 404, 409, 422) },
		},
		form: {
			summary: "A form and its counts (§5.65)",
			parameters: [id],
			responses: { "200": answer("The form", "Form"), ...failures(401, 403, 404) },
		},
		updateForm: {
			summary: "Change a form, or turn it off (§5.65)",
			parameters: [id],
			requestBody: { required: true, ...body("FormChange") },
			responses: { "200": answer("The form", "Form"), ...failures(400, 401, 403, 404, 409, 422) },
		},
		deleteForm: {
			summary: "Delete a form and every submission it kept (§5.65)",
			parameters: [id],
			responses: { "200": answer("How many went", "FormErased"), ...failures(401, 403, 404) },
		},
		listFormSubmissions: {
			summary:
				"What people wrote (§5.65), newest first: the inbox unless `view` says `spam` or `all`; `form_submission:read` by name",
			parameters: [
				query("form", "One form's alone"),
				query("view", "`inbox` (the default), `spam` or `all`"),
				query("before", "The `next` a page gave"),
				query("limit", `At most ${MAX_PAGE}, 50 unless set`),
			],
			responses: { "200": answer("A page", "FormSubmissions"), ...failures(400, 401, 403, 404) },
		},
		formSubmission: {
			summary: "One submission, opened (§5.65)",
			parameters: [id],
			responses: { "200": answer("It", "FormSubmission"), ...failures(401, 403, 404) },
		},
		updateFormSubmission: {
			summary:
				"Mark one spam or not (§5.65): moved, and kept as long as its new place keeps; one moved out of spam is not sent on",
			parameters: [id],
			requestBody: { required: true, ...body("FormSubmissionMark") },
			responses: { "200": answer("It", "FormSubmission"), ...failures(400, 401, 403, 404) },
		},
		deleteFormSubmission: {
			summary: "Delete one submission (§5.65)",
			parameters: [id],
			responses: { "204": { description: "Gone" }, ...failures(401, 403, 404) },
		},
		exportFormSubmissions: {
			summary: `A form's submissions as CSV or JSON (§5.65), at most ${MAX_EXPORT}: a cell a spreadsheet would run as a formula starts with \`'\``,
			parameters: [
				query("form", "The form"),
				query("view", "`inbox` (the default), `spam` or `all`"),
				query("format", "`csv` (the default) or `json`"),
			],
			responses: {
				"200": { description: "The file", content: { "text/csv": {}, "application/json": {} } },
				...failures(400, 401, 403, 404),
			},
		},
		eraseFormSubmissions: {
			summary:
				"Delete every submission holding an email address (§5.65), for a person who asks: matched by the address's keyed hash",
			requestBody: { required: true, ...body("FormErase") },
			responses: { "200": answer("How many went", "FormErased"), ...failures(400, 401, 403, 404) },
		},
		listFormDestinations: {
			summary: "Where a form's submissions are sent (§5.65): never their URLs or addresses",
			parameters: [id],
			responses: {
				"200": answer("Its destinations", "FormDestinations"),
				...failures(401, 403, 404),
			},
		},
		createFormDestination: {
			summary:
				"Send a form's submissions somewhere (§5.65): a webhook, a Slack, Discord or Teams channel's incoming webhook, or confirmed addresses; through the destinations queue and its dead letters; spam never",
			parameters: [id],
			requestBody: { required: true, ...body("FormDestinationRequest") },
			responses: {
				"201": { description: "The destination made, a hog function" },
				...failures(400, 401, 403, 404),
			},
		},
		deleteFormDestination: {
			summary: "Stop sending a form's submissions somewhere (§5.65)",
			parameters: [id, path("destination")],
			responses: { "204": { description: "Gone" }, ...failures(401, 403, 404) },
		},
		listFormAddresses: {
			summary: "Addresses that may be emailed submissions, confirmed or waiting (§5.65)",
			responses: { "200": answer("The addresses", "FormAddresses"), ...failures(401, 403, 404) },
		},
		addFormAddress: {
			summary:
				"Email an address a link that confirms it, a day long (§5.65); once confirmed, it may be a form's email destination",
			requestBody: { required: true, ...body("FormAddressRequest") },
			responses: {
				"201": answer("The address, waiting", "FormAddress"),
				...failures(400, 401, 403, 404),
			},
		},
		removeFormAddress: {
			summary: "Forget an address (§5.65)",
			parameters: [path("email")],
			responses: { "204": { description: "Gone" }, ...failures(401, 403, 404) },
		},
		formAddressPage: {
			summary:
				"The confirmation link's page (§5.65): a button, so a mail scanner opening the link confirms nothing",
			parameters: [query("token", "The link's")],
			responses: { "200": html("The page"), ...failures(400) },
		},
		verifyFormAddress: {
			summary: "Confirm an address by its link's token, once (§5.65)",
			responses: {
				"200": html("Confirmed"),
				"410": html("Expired or used"),
				...failures(400, 404),
			},
		},
	};
}
