import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import type { ReactNode } from "react";

/**
 * A change asked again before it is made: what it does, and the one button
 * that does it, named for it; Cancel, Escape or a click outside keeps
 * things as they are. Why it failed, where it did, is said in it.
 */
export function Confirm({
	open,
	onOpenChange,
	title,
	description,
	action,
	pending,
	error,
	notice,
	onConfirm,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	description: ReactNode;
	/** The button's words: "Delete the dashboard". */
	action: string;
	pending: boolean;
	error?: Error | null;
	/** What the change answered, where it changed nothing yet: a change request, say. */
	notice?: ReactNode;
	onConfirm: () => void;
}) {
	return (
		<Dialog.Root open={open} onOpenChange={onOpenChange}>
			<Dialog>
				<div className="flex flex-col gap-4 p-6">
					<Dialog.Title>{title}</Dialog.Title>
					<Dialog.Description>{description}</Dialog.Description>
					{notice}
					{error && <Banner variant="error" title="Not changed" description={error.message} />}
					<div className="flex justify-end gap-2">
						<Dialog.Close
							render={(props) => (
								<Button {...props} variant="secondary">
									Cancel
								</Button>
							)}
						/>
						<Button variant="destructive" loading={pending} onClick={onConfirm}>
							{action}
						</Button>
					</div>
				</div>
			</Dialog>
		</Dialog.Root>
	);
}
