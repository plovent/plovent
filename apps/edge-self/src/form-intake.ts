/**
 * A form's submission a site's Worker took (`@plovent/worker`'s `forms.ts`,
 * API.md §5.65), at `/posthog/form`: what the Worker says of its own checks,
 * the honeypot and Turnstile, is believed only where the Worker is the one
 * saying it.
 *
 * - **Through the `Site` entrypoint**, the request the site's own: only a
 *   Worker on this account holds such a binding, and a visitor's request it
 *   passes on carries `x-plovent-visitor` (`proxiedVisitor`), so is no such
 *   request. The visitor's address and country are the Worker's word, in
 *   the body.
 * - **From a site's Worker over the internet**, with its proxy secret and
 *   the body signed under a key the secret derives (`fromTheInternet`, which
 *   refuses it unsigned: a generic proxy holds the same secret and passes a
 *   visitor's own `/_p/form` on with it), for its secret's project alone: the
 *   visitor's address and country are those its headers named, whatever the
 *   body says.
 * - **Anything else**, a visitor posting to the deployment itself with a
 *   verdict of its own making, is refused, 403.
 */

import type { FormsDeps } from "@plovent/api";
import { takeSubmission } from "@plovent/api";
import { placeOf, proxiedProject } from "./proxied.ts";

/** The most bytes a site's Worker hands over with one submission. */
export const FORM_INTAKE_MAX_BYTES = 256 * 1024;

const refusal = (status: number, code: string, detail: string) =>
	Response.json(
		{ type: status === 403 ? "permission_denied" : "invalid_request", code, detail },
		{ status },
	);

/** A submission handed over, taken for the project its token names, or refused. */
export async function formIntake(
	request: Request,
	forms: FormsDeps | undefined,
	context: {
		/** Whether it came through the `Site` entrypoint as the site's own request. */
		bound: boolean;
		/** The project a token is, null for none. */
		project: (token: string) => Promise<string | null>;
		now?: number;
	},
): Promise<Response> {
	if (request.method !== "POST")
		return new Response(null, { status: 405, headers: { allow: "POST" } });
	const proxied = proxiedProject(request);
	if (!context.bound && proxied === undefined)
		return refusal(
			403,
			"not_the_site",
			"a form's submission is handed over by the site's own Worker: post the form to the site's `/_p/f/<form>`",
		);
	if (!forms)
		return refusal(
			404,
			"not_configured",
			"forms need the FORMS Durable Object, which this deployment has not bound",
		);
	const text = await request.text();
	if (text.length > FORM_INTAKE_MAX_BYTES)
		return refusal(413, "too_large", `the body is over ${FORM_INTAKE_MAX_BYTES} bytes`);
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return refusal(400, "invalid_json", "a form's submission is JSON");
	}
	if (body === null || typeof body !== "object" || Array.isArray(body))
		return refusal(400, "invalid_json", "a form's submission is a JSON object");
	const record = body as Record<string, unknown>;
	const project = typeof record.api_key === "string" ? await context.project(record.api_key) : null;
	if (!project) return refusal(401, "invalid_api_key", "`api_key` is no project's token here");
	if (proxied !== undefined && proxied !== project)
		return refusal(403, "wrong_project", "the proxy secret is another project's");
	if (record.read_confirmation === true) {
		const form =
			typeof record.form === "string" && /^[a-z0-9][a-z0-9_-]{0,63}$/.test(record.form)
				? await forms.store(project).getForm(record.form)
				: null;
		return Response.json(
			{ message: form?.enabled && form.layout ? (form.success_message ?? null) : null },
			{
				headers: { "cache-control": "no-store" },
			},
		);
	}
	if (proxied !== undefined) {
		// A trusted proxy names its visitor in its headers, as `fromTheInternet` took them.
		const said = record.visitor;
		const country = placeOf(request)?.country;
		const address = request.headers.get("cf-connecting-ip");
		const {
			address: _claimed,
			country: _placed,
			...rest
		} = said !== null && typeof said === "object" ? (said as Record<string, unknown>) : {};
		record.visitor = {
			...rest,
			...(address ? { address } : {}),
			...(typeof country === "string" ? { country } : {}),
		};
	}
	return takeSubmission(forms, project, record, context.now ?? Date.now());
}
