import { Button } from "@cloudflare/kumo/components/button";
import { Dialog } from "@cloudflare/kumo/components/dialog";
import { XIcon } from "@phosphor-icons/react";
import type { ReactNode } from "react";

/**
 * A closer look over the screen, which keeps its place beneath: a title,
 * what it is under it, and a body that scrolls on its own. Closed by its
 * button, Escape, or a click outside.
 */
export function Panel({
	open,
	onOpenChange,
	title,
	description,
	children,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: ReactNode;
	description?: ReactNode;
	children: ReactNode;
}) {
	return (
		<Dialog.Root open={open} onOpenChange={onOpenChange}>
			<Dialog size="xl">
				<div className="panel-height flex flex-col gap-4 p-6">
					<div className="flex items-start justify-between gap-4">
						{/* A title with nowhere to break, a page's address, broken where the line ends rather than cut off. */}
						<div className="flex min-w-0 flex-col gap-1 wrap-anywhere">
							<Dialog.Title>{title}</Dialog.Title>
							{description && <Dialog.Description>{description}</Dialog.Description>}
						</div>
						<Dialog.Close
							aria-label="Close"
							render={(props) => (
								<Button
									{...props}
									variant="secondary"
									shape="square"
									size="sm"
									icon={<XIcon />}
									aria-label="Close"
								/>
							)}
						/>
					</div>
					<div className="min-h-0 overflow-y-auto">{children}</div>
				</div>
			</Dialog>
		</Dialog.Root>
	);
}
