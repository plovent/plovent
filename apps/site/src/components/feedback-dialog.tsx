import { type SubmitEvent, useEffect, useRef, useState } from "react";

import {
	FEEDBACK_ACTION,
	FEEDBACK_KINDS,
	type FeedbackKind,
	onOpenFeedback,
} from "../lib/feedback.ts";

/** What sending can come back with: sent, or why not. */
export type FeedbackOutcome = "sent" | "invalid" | "check" | "busy" | "unavailable" | "failed";

export interface FeedbackFields {
	kind: FeedbackKind;
	subject: string;
	message: string;
	reply: string;
	website: string;
	token: string;
}

const SAID: Record<Exclude<FeedbackOutcome, "sent">, string> = {
	invalid: "Something's missing: a subject, a message and an email we can reply to.",
	check: "The bot check didn't pass. Try again in a moment.",
	busy: "That's a few messages in a minute. Give it a moment and send again.",
	unavailable: "The form can't send right now. Write to feedback@plovent.com instead.",
	failed: "That didn't go through. Try again, or write to feedback@plovent.com.",
};

/** A form field's text: a file, or a field that isn't there, is no text. */
const textOf = (value: FormDataEntryValue | null) => (typeof value === "string" ? value : "");

/** Turnstile's browser API, as far as the dialog uses it. */
interface Turnstile {
	render(
		element: HTMLElement,
		options: {
			sitekey: string;
			/** Named in the token, and checked on the server with it. */
			action: string;
			callback: (token: string) => void;
			"expired-callback": () => void;
			"error-callback": () => void;
			theme: "auto";
			size: "flexible";
			appearance: "interaction-only";
		},
	): string;
	reset(id: string): void;
	remove(id: string): void;
}
declare global {
	interface Window {
		turnstile?: Turnstile;
	}
}

/** Turnstile's script, loaded once, the first time the dialog opens. */
let loading: Promise<Turnstile> | null = null;
const loadTurnstile = () => {
	loading ??= new Promise<Turnstile>((resolve, reject) => {
		if (window.turnstile) return resolve(window.turnstile);
		const script = document.createElement("script");
		script.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
		script.async = true;
		script.addEventListener("load", () =>
			window.turnstile ? resolve(window.turnstile) : reject(new Error("no turnstile")),
		);
		script.addEventListener("error", () => {
			loading = null;
			reject(new Error("turnstile did not load"));
		});
		document.head.append(script);
	});
	return loading;
};

/**
 * The feedback dialog: what kind, a subject, the message, and an email to reply
 * to, behind Turnstile's bot check, which stays out of sight unless it needs the
 * visitor. Anything on the page opens it with `openFeedback(kind)`. `onSend`
 * does the sending; `siteKey` fetches Turnstile's key when it first opens.
 */
export function FeedbackDialog({
	onSend,
	siteKey,
}: {
	onSend: (fields: FeedbackFields, form: HTMLFormElement) => Promise<FeedbackOutcome>;
	siteKey: () => Promise<string | null>;
}) {
	const dialog = useRef<HTMLDialogElement>(null);
	const check = useRef<HTMLDivElement>(null);
	const widget = useRef<string | null>(null);
	const [kind, setKind] = useState<FeedbackKind>("idea");
	const [token, setToken] = useState("");
	const [state, setState] = useState<"idle" | "sending" | FeedbackOutcome>("idle");

	useEffect(
		() =>
			onOpenFeedback((next) => {
				setKind(next);
				setState("idle");
				dialog.current?.showModal();
				if (widget.current !== null) return;
				void siteKey()
					.then(async (key) => {
						if (!key) return setState("unavailable");
						const turnstile = await loadTurnstile();
						if (!check.current || widget.current !== null) return;
						widget.current = turnstile.render(check.current, {
							sitekey: key,
							action: FEEDBACK_ACTION,
							callback: setToken,
							"expired-callback": () => setToken(""),
							"error-callback": () => setToken(""),
							theme: "auto",
							size: "flexible",
							appearance: "interaction-only",
						});
					})
					.catch(() => setState("unavailable"));
			}),
		[siteKey],
	);

	const submit = async (event: SubmitEvent<HTMLFormElement>) => {
		event.preventDefault();
		const form = event.currentTarget;
		const data = new FormData(form);
		setState("sending");
		const outcome = await onSend(
			{
				kind,
				subject: textOf(data.get("subject")),
				message: textOf(data.get("message")),
				reply: textOf(data.get("reply")),
				website: textOf(data.get("website")),
				token,
			},
			form,
		);
		setState(outcome);
		// A token is good for one check: a new one for the next message.
		if (widget.current !== null) window.turnstile?.reset(widget.current);
		setToken("");
		if (outcome === "sent") form.reset();
	};

	const field =
		"w-full min-w-0 rounded-corner border border-dashed border-line-strong bg-page px-3 py-2 text-small text-ink placeholder:text-muted focus-visible:border-solid focus-visible:border-accent focus-visible:outline-none";
	return (
		// oxlint-disable-next-line jsx-a11y/click-events-have-key-events, jsx-a11y/no-noninteractive-element-interactions -- a click on the backdrop; Escape already closes a modal dialog
		<dialog
			ref={dialog}
			className="feedback-dialog"
			aria-labelledby="feedback-title"
			onClick={(event) => {
				// A click on the backdrop, outside the panel, closes it.
				if (event.target === event.currentTarget) event.currentTarget.close();
			}}
		>
			<form
				className="grid gap-space-m p-space-xl"
				data-plovent-no-autocapture
				onSubmit={(event) => void submit(event)}
			>
				<div className="flex items-start justify-between gap-space-m">
					<h2
						id="feedback-title"
						className="m-0 font-display text-cta font-medium tracking-head text-strong"
					>
						Tell us
					</h2>
					<button
						type="button"
						className="press cursor-pointer rounded-corner px-2 text-body text-muted hover:text-ink"
						aria-label="Close"
						onClick={() => dialog.current?.close()}
					>
						×
					</button>
				</div>
				<label className="grid gap-1.5 text-small text-muted">
					What it&apos;s about
					<select
						name="kind"
						className={field}
						value={kind}
						onChange={(event) => setKind(event.currentTarget.value as FeedbackKind)}
					>
						{FEEDBACK_KINDS.map((each) => (
							<option key={each.id} value={each.id}>
								{each.label}
							</option>
						))}
					</select>
				</label>
				<label className="grid gap-1.5 text-small text-muted">
					Subject
					<input
						name="subject"
						required
						maxLength={150}
						className={field}
						placeholder={kind === "competitor" ? "Which product?" : "In a few words"}
					/>
				</label>
				<label className="grid gap-1.5 text-small text-muted">
					Message
					<textarea
						name="message"
						required
						maxLength={4000}
						rows={5}
						className={field}
						placeholder={
							kind === "competitor"
								? "What do you pay them, and for what? We're probably more cost effective; if we're not, we want to know."
								: "As much or as little as you like"
						}
					/>
				</label>
				<label className="grid gap-1.5 text-small text-muted">
					Your email, so we can reply
					<input
						name="reply"
						type="email"
						required
						maxLength={200}
						className={field}
						autoComplete="email"
					/>
					<span className="text-label text-muted">
						Used only to reply.{" "}
						<a
							className="text-ink underline decoration-line-strong underline-offset-3"
							href="/privacy#contact"
						>
							How we handle it
						</a>
					</span>
				</label>
				{/* Not for people: hidden from sight and from the keyboard, so only a bot fills it. */}
				<input
					name="website"
					tabIndex={-1}
					autoComplete="off"
					className="hidden"
					aria-hidden="true"
				/>
				<div ref={check} />
				<div className="flex flex-wrap items-center justify-between gap-space-m">
					<p className="m-0 min-h-5 text-small text-muted" aria-live="polite">
						{state === "sent" && "Thanks. It's on its way to us, and we'll write back."}
						{state !== "idle" && state !== "sending" && state !== "sent" && SAID[state]}
					</p>
					<button
						type="submit"
						disabled={state === "sending" || !token}
						className="press min-h-10 cursor-pointer rounded-corner bg-action px-4 text-small font-medium text-action-ink shadow-action hover:bg-action-hover hover:text-action-hover-ink disabled:cursor-not-allowed disabled:opacity-60"
					>
						{state === "sending" ? "Sending…" : token ? "Send" : "Checking…"}
					</button>
				</div>
			</form>
		</dialog>
	);
}
