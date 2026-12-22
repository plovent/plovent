import { Button } from "@cloudflare/kumo/components/button";
import { Empty } from "@cloudflare/kumo/components/empty";
import { ArrowClockwiseIcon, LockSimpleIcon, WarningCircleIcon } from "@phosphor-icons/react";
import { QueryErrorResetBoundary } from "@tanstack/react-query";
import { useRouterState } from "@tanstack/react-router";
import { Component, type ReactNode, Suspense } from "react";

import { ApiError } from "../lib/api.ts";

/**
 * Where a question's answer goes: its placeholder until the first answer,
 * and its failure, with Try again, in its place, so one question failing
 * leaves the rest of the screen. A failure is asked again once the address
 * changes, as another project or range does, not only from Try again.
 */
export function Asked({
	fallback,
	above,
	children,
}: {
	fallback: ReactNode;
	/** Over the placeholder and the failure alike: a screen's header, so neither leaves the page without one. */
	above?: ReactNode;
	children: ReactNode;
}) {
	const at = useRouterState({ select: (state) => state.location.href });
	return (
		<QueryErrorResetBoundary>
			{({ reset }) => (
				<Catch onReset={reset} at={at} above={above}>
					<Suspense
						fallback={
							<>
								{above}
								{fallback}
							</>
						}
					>
						{children}
					</Suspense>
				</Catch>
			)}
		</QueryErrorResetBoundary>
	);
}

/** A card's place held at its height while its first answer comes. */
export function Placeholder({ height }: { height: "kpi" | "chart" | "list" }) {
	return (
		<div
			className={
				height === "kpi"
					? "skeleton h-6 w-24 rounded-md"
					: height === "chart"
						? "skeleton h-60 w-full rounded-md"
						: "skeleton h-72 w-full rounded-md"
			}
			aria-hidden
		/>
	);
}

/** The permission a refusal names, as the API writes it: `link:read`. */
const SCOPE = /`([a-z_]+:[a-z_]+)`/;

/**
 * What went wrong asking, said where the answer would be, with a way to ask
 * again. A refusal is no failure: it names the permission missing, and who
 * can give it, as asking again would not.
 */
export function Failed({ error, retry }: { error: Error; retry: () => void }) {
	if (error instanceof ApiError && error.status === 403) {
		const scope = SCOPE.exec(error.message)?.[1];
		return (
			<Empty
				size="sm"
				icon={<LockSimpleIcon size={28} />}
				title="You don't have access to this"
				description={
					scope
						? `It needs the ${scope} permission. Whoever runs this deployment can add it to your account.`
						: error.message
				}
			/>
		);
	}
	return (
		<div className="flex flex-col items-start gap-3 py-2 text-sm" role="alert">
			<span className="flex items-start gap-2 text-kumo-danger">
				<WarningCircleIcon size={18} className="shrink-0" aria-hidden />
				<span>{error.message}</span>
			</span>
			<Button size="sm" variant="secondary" icon={<ArrowClockwiseIcon />} onClick={retry}>
				Try again
			</Button>
		</div>
	);
}

/** Catches a card's failure, so one question failing leaves the rest of the screen. */
class Catch extends Component<
	{ children: ReactNode; onReset: () => void; at: string; above?: ReactNode },
	{ error: Error | null }
> {
	override state = { error: null as Error | null };

	static getDerivedStateFromError(error: unknown) {
		return { error: error instanceof Error ? error : new Error(String(error)) };
	}

	override componentDidUpdate(previous: { at: string }) {
		if (this.state.error && previous.at !== this.props.at) {
			this.props.onReset();
			// react-error-boundary's resetKeys, as it does it: the queries' reset
			// must come before the children ask again, which a derived state can't order.
			// oxlint-disable-next-line react/no-did-update-set-state
			this.setState({ error: null });
		}
	}

	override render() {
		const { error } = this.state;
		if (!error) return this.props.children;
		return (
			<>
				{this.props.above}
				<Failed
					error={error}
					retry={() => {
						this.props.onReset();
						this.setState({ error: null });
					}}
				/>
			</>
		);
	}
}

/** Nothing to show yet, and where to go about it. */
export function Nothing({
	title,
	description,
	action,
}: {
	title: string;
	description: string;
	action?: ReactNode;
}) {
	return <Empty size="sm" title={title} description={description} contents={action} />;
}
