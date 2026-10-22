/**
 * The pieces the sign-in and install flow is built of: a pane of glass, the
 * sign-in button, rows to choose from, the install's steps, form fields, and
 * the hosted waitlist. Each owns its markup and classes; src/features/start
 * composes them.
 */

import { CaretRightIcon, CheckIcon } from "@phosphor-icons/react/ssr";
import { type CSSProperties, type ReactNode, useState } from "react";

import { cx } from "../lib/cx.ts";
import { Button } from "./button.tsx";
import { CloudflareLogo } from "./cloudflare-logo.tsx";
import { GlassLayer } from "./glass-layer.tsx";
import { Morph } from "./morph.tsx";

/** A pane of glass over the weather: where each step of the flow sits. */
export function Panel({ children, enter }: { children: ReactNode; enter?: number }) {
	return (
		<div
			className={cx(
				"relative isolate grid gap-space-xl rounded-corner p-space-xl frost-glass shadow-panel sm:p-space-2xl",
				enter !== undefined && "enter-materialize",
			)}
			style={enter === undefined ? undefined : ({ "--d": enter } as React.CSSProperties)}
		>
			<GlassLayer depth={10} dome={8} strength={14} blur={8} />
			{children}
		</div>
	);
}

/**
 * "Sign in with Cloudflare", drawn as Cloudflare's Deploy to Cloudflare
 * button is, its logo included. A plain link, so it works before the page's
 * scripts have.
 */
export function SignInButton({ onClick }: { onClick?: (link: HTMLAnchorElement) => void }) {
	return (
		<Button
			variant="cloudflare"
			href="/auth/cloudflare"
			onClick={(event) => onClick?.(event.currentTarget)}
		>
			<CloudflareLogo height={18} />
			Sign in with Cloudflare
		</Button>
	);
}

/** A list of rows to choose one from: accounts, deployments. */
export function ChoiceList({ label, children }: { label: string; children: ReactNode }) {
	return (
		<ul className="m-0 grid list-none gap-space-xs p-0" aria-label={label}>
			{children}
		</ul>
	);
}

const STATUS_TONE = {
	ready: "bg-good-tint text-good",
	waiting: "bg-warn-tint text-warn",
	plain: "bg-raised text-muted",
} as const;

/** One row of a ChoiceList: a link with a name, what it is, and where it stands. */
export function Choice({
	href,
	title,
	meta,
	status,
	tone = "plain",
	external = false,
}: {
	href: string;
	title: string;
	meta?: string;
	status?: string;
	tone?: keyof typeof STATUS_TONE;
	external?: boolean;
}) {
	return (
		<li className="m-0">
			<a
				className="press group flex min-h-16 items-center gap-space-m rounded-corner px-space-l py-space-m text-ink no-underline hover:bg-raised"
				href={href}
				{...(external ? { target: "_blank", rel: "noreferrer" } : {})}
			>
				<span className="grid min-w-0 flex-1 gap-space-2xs">
					<span className="truncate font-medium">{title}</span>
					{meta && <span className="truncate text-small text-muted">{meta}</span>}
				</span>
				{status && (
					<span
						className={cx(
							"shrink-0 rounded-corner px-space-s py-space-xs font-mono text-micro font-medium uppercase tracking-label",
							STATUS_TONE[tone],
						)}
					>
						{status}
					</span>
				)}
				<CaretRightIcon
					size={16}
					className="shrink-0 text-muted transition-transform duration-200 ease-out group-hover:translate-x-0.5 group-hover:text-ink"
					aria-hidden="true"
				/>
			</a>
		</li>
	);
}

/** One step of an install, as StepList draws it. */
export interface StepView {
	id: string;
	label: string;
	detail: string;
	state: "waiting" | "running" | "done" | "failed" | "needs-you";
	error?: string;
}

const STEP_SPOKEN = {
	waiting: "waiting",
	running: "in progress",
	done: "done",
	failed: "failed",
	"needs-you": "waiting on you",
};

/**
 * An install's steps, each with a mark for where it stands. A mark is keyed
 * by its state, so each new one arrives (CSS @starting-style) rather than
 * swapping in.
 */
export function StepList({ steps }: { steps: readonly StepView[] }) {
	return (
		<ol className="m-0 grid list-none gap-space-l p-0">
			{steps.map((step) => (
				<li
					key={step.id}
					className="grid grid-cols-step items-start gap-x-space-m"
					aria-label={`${step.label}: ${STEP_SPOKEN[step.state]}`}
				>
					<StepMark key={step.state} state={step.state} />
					<span className="grid gap-space-2xs">
						<span
							className={cx(
								"font-medium transition-colors duration-200 ease-gentle",
								step.state === "waiting" ? "text-muted" : "text-ink",
							)}
						>
							{step.label}
						</span>
						<span className="text-small text-muted">{step.detail}</span>
						{step.error && <span className="text-small text-warn">{step.error}</span>}
					</span>
				</li>
			))}
		</ol>
	);
}

function StepMark({ state }: { state: StepView["state"] }) {
	const base = "step-mark mt-0.5 grid size-5 place-items-center rounded-full";
	switch (state) {
		case "waiting":
			return <span className={cx(base, "step-ring")} aria-hidden="true" />;
		case "running":
			return <span className={cx(base, "step-spin")} aria-hidden="true" />;
		case "done":
			return (
				<span className={cx(base, "bg-good text-page")} aria-hidden="true">
					<CheckIcon size={12} weight="bold" />
				</span>
			);
		case "needs-you":
			return <span className={cx(base, "step-needs-you")} aria-hidden="true" />;
		case "failed":
			return (
				<span
					className={cx(base, "bg-warn font-mono text-micro font-bold text-page")}
					aria-hidden="true"
				>
					!
				</span>
			);
	}
}

/** A text field with its label, a hint under it, and the problem in place of the hint. */
export function TextField({
	label,
	name,
	value,
	onChange,
	hint,
	problem,
}: {
	label: string;
	name: string;
	value: string;
	onChange: (value: string) => void;
	hint?: string;
	problem?: string;
}) {
	const id = `field-${name}`;
	return (
		<div className="grid gap-space-s">
			<label className="text-small font-medium text-ink" htmlFor={id}>
				{label}
			</label>
			<input
				id={id}
				name={name}
				value={value}
				autoComplete="off"
				autoCapitalize="none"
				spellCheck={false}
				aria-invalid={problem ? true : undefined}
				aria-describedby={`${id}-note`}
				className="min-h-12 rounded-corner border border-line-strong bg-page px-space-l font-mono text-body text-ink outline-none transition duration-150 ease-gentle focus:border-accent focus:shadow-glow aria-invalid:border-warn"
				onChange={(event) => onChange(event.currentTarget.value)}
			/>
			<span id={`${id}-note`} className={cx("text-small", problem ? "text-warn" : "text-muted")}>
				{problem ?? hint}
			</span>
		</div>
	);
}

/** Choose one of a few: radios drawn as cards side by side. */
export function CardChoice<T extends string>({
	label,
	name,
	options,
	value,
	onChange,
	marks,
}: {
	label: string;
	name: string;
	options: readonly { id: T; label: string; note: string }[];
	value: T;
	onChange: (value: T) => void;
	/** A mark for each option, drawn above its label. */
	marks?: Record<T, ReactNode>;
}) {
	const chosen = Math.max(
		0,
		options.findIndex((option) => option.id === value),
	);
	return (
		<fieldset className="m-0 grid gap-space-s border-0 p-0">
			<legend className="mb-space-s p-0 text-small font-medium text-ink">{label}</legend>
			<div className="relative">
				<div className="choice-grid grid gap-space-s sm:grid-cols-3">
					{options.map((option) => (
						<label
							key={option.id}
							className="press grid cursor-pointer content-start gap-space-2xs rounded-corner border border-line-strong bg-page px-space-l py-space-m has-focus-visible:outline-2 has-focus-visible:outline-accent"
						>
							<input
								className="sr-only"
								type="radio"
								name={name}
								value={option.id}
								checked={value === option.id}
								onChange={() => onChange(option.id)}
							/>
							{marks && (
								<span className="mb-space-xs flex h-8 items-center">{marks[option.id]}</span>
							)}
							<span className="font-medium text-ink">{option.label}</span>
							<span className="text-small text-muted">{option.note}</span>
						</label>
					))}
				</div>
				{/* The chosen card's glow: a copy of the grid drawn chosen, clipped to the one chosen.
				    The clip moves, so the glow slides across to a new choice rather than jumping. */}
				<div
					className="choice-glow choice-grid pointer-events-none absolute inset-0 grid gap-space-s sm:grid-cols-3"
					style={{ "--i": chosen, "--n": options.length } as CSSProperties}
					aria-hidden="true"
				>
					{options.map((option) => (
						<span key={option.id} className="choice-ring rounded-corner" />
					))}
				</div>
			</div>
		</fieldset>
	);
}

/** A form whose fields sit straight in the panel's grid, sent by script. */
export function Form({ onSubmit, children }: { onSubmit: () => void; children: ReactNode }) {
	return (
		<form
			className="contents"
			onSubmit={(event) => {
				event.preventDefault();
				onSubmit();
			}}
		>
			{children}
		</form>
	);
}

/** A form's own button: the orange pill, saying what it is doing while it does it. */
export function SubmitButton({ children, pending }: { children: string; pending?: string }) {
	return (
		<button
			type="submit"
			disabled={pending !== undefined}
			className="press inline-flex min-h-12 cursor-pointer items-center justify-self-start rounded-corner bg-action px-6 font-sans text-cta font-medium leading-none text-action-ink shadow-action hover:bg-action-hover hover:text-action-hover-ink hover:shadow-action-hover disabled:cursor-progress disabled:opacity-80"
		>
			<Morph value={pending ?? children} />
		</button>
	);
}

/** A quiet button: secondary actions, beside a SubmitButton or on their own. */
export function QuietButton({ children, onClick }: { children: string; onClick: () => void }) {
	return (
		<button
			type="button"
			className="press inline-flex min-h-12 cursor-pointer items-center rounded-corner px-5 font-sans text-cta font-medium leading-none text-ink hover:bg-raised"
			onClick={onClick}
		>
			{children}
		</button>
	);
}

/** Sign out: a form that POSTs, so no link or prefetch can sign anyone out. */
export function SignOut({ email }: { email: string }) {
	return (
		<form
			className="flex items-center gap-space-m text-small"
			method="post"
			action="/auth/sign-out"
		>
			<span className="truncate text-muted max-sm:hidden">{email}</span>
			<button
				type="submit"
				className="press cursor-pointer rounded-corner px-space-m py-space-s font-medium text-ink hover:bg-raised"
			>
				Sign out
			</button>
		</form>
	);
}

/** A link in running text. */
export function TextLink({ href, children }: { href: string; children: ReactNode }) {
	return (
		<a
			className="cursor-pointer text-ink underline decoration-line-strong underline-offset-4 transition-colors duration-150 ease-gentle hover:decoration-ink"
			href={href}
		>
			{children}
		</a>
	);
}

/**
 * The hosted plovent's waitlist: an address, and nothing else asked. Says it
 * worked in place of the form.
 */
export function WaitlistForm({
	join,
}: {
	join: (email: string) => Promise<{ joined: true } | { problem: string }>;
}) {
	const [email, setEmail] = useState("");
	const [state, setState] = useState<"idle" | "sending" | "joined">("idle");
	const [problem, setProblem] = useState<string>();
	const submit = async () => {
		setState("sending");
		const result = await join(email).catch(() => ({
			problem: "That didn't go through; try again",
		}));
		setProblem("problem" in result ? result.problem : undefined);
		setState("joined" in result ? "joined" : "idle");
	};
	if (state === "joined")
		return (
			<output className="enter flex items-center gap-space-s text-small text-good">
				<CheckIcon size={16} weight="bold" aria-hidden="true" />
				You&apos;re on the list. We&apos;ll write when hosted opens.
			</output>
		);
	return (
		<Form onSubmit={() => void submit()}>
			<div className="grid gap-space-s">
				<label className="text-small font-medium text-ink" htmlFor="waitlist-email">
					Or let us host it: join the waitlist
				</label>
				<div className="flex gap-space-s max-xs:flex-col">
					<input
						id="waitlist-email"
						type="email"
						required
						autoComplete="email"
						placeholder="you@company.com"
						value={email}
						aria-invalid={problem ? true : undefined}
						className="min-h-11 min-w-0 flex-1 rounded-corner border border-line-strong bg-page px-space-l text-body text-ink outline-none transition duration-150 ease-gentle focus:border-accent focus:shadow-glow"
						onChange={(event) => setEmail(event.currentTarget.value)}
					/>
					<button
						type="submit"
						disabled={state === "sending"}
						className="press min-h-11 cursor-pointer rounded-corner bg-raised px-5 font-medium text-ink hover:bg-line disabled:cursor-progress"
					>
						<Morph value={state === "sending" ? "Joining…" : "Join"} />
					</button>
				</div>
				{problem && <span className="text-small text-warn">{problem}</span>}
			</div>
		</Form>
	);
}
