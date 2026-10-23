/**
 * The Cloudflare account a screen is about, as the person sees it at the top
 * of it: its avatar and name, and a menu of their other accounts to switch
 * to, or all of them at /start.
 */

import { Menu } from "@base-ui/react/menu";
import { CaretUpDownIcon, CheckIcon } from "@phosphor-icons/react/ssr";
import { Link } from "@tanstack/react-router";

/** An account as the menu shows it. */
export interface MenuAccount {
	id: string;
	name: string;
}

/**
 * What an account is called, without the "'s Account" Cloudflare adds to a
 * new one's owner: "ada@example.com's Account" is ada@example.com's.
 */
const shortNameOf = (account: MenuAccount) => account.name.replace(/'s Account$/u, "");

/** A circle with the account's first letter: Cloudflare accounts have no picture. */
function Avatar({ account, size = "md" }: { account: MenuAccount; size?: "sm" | "md" }) {
	return (
		<span
			className={
				size === "md"
					? "grid size-7 flex-none place-items-center rounded-full bg-accent-wash font-medium text-small text-accent-ink"
					: "grid size-6 flex-none place-items-center rounded-full bg-accent-wash font-medium text-label text-accent-ink"
			}
			aria-hidden="true"
		>
			{shortNameOf(account).charAt(0).toUpperCase()}
		</span>
	);
}

export function AccountMenu({
	account,
	accounts,
}: {
	account: MenuAccount;
	accounts: readonly MenuAccount[];
}) {
	return (
		<Menu.Root>
			<Menu.Trigger className="press flex max-w-full cursor-pointer items-center gap-space-s self-start rounded-corner border border-line-strong bg-glass py-space-xs ps-space-xs pe-space-s text-small text-ink outline-none backdrop-blur-sm hover:bg-raised focus-visible:outline-2 focus-visible:outline-accent data-popup-open:bg-raised">
				<Avatar account={account} />
				<span className="truncate font-medium">{account.name}</span>
				<CaretUpDownIcon size={14} className="flex-none text-muted" aria-hidden="true" />
			</Menu.Trigger>
			<Menu.Portal>
				<Menu.Positioner className="z-50" sideOffset={6} align="start">
					<Menu.Popup className="pm-popup min-w-(--anchor-width) max-w-(--available-width) rounded-corner border border-line-strong bg-page p-space-xs shadow-tip outline-none">
						<Menu.Group>
							<Menu.GroupLabel className="px-space-s pt-space-xs pb-space-s font-mono text-micro font-medium uppercase tracking-label text-muted">
								Cloudflare accounts
							</Menu.GroupLabel>
							{accounts.map((one) => (
								<Menu.LinkItem
									key={one.id}
									render={<Link to="/start/$account" params={{ account: one.id }} />}
									className="flex cursor-pointer items-center gap-space-s rounded-corner py-space-xs ps-space-xs pe-space-s text-small text-muted outline-none data-highlighted:bg-raised data-highlighted:text-ink"
								>
									<Avatar account={one} size="sm" />
									<span className="flex-1 truncate">{one.name}</span>
									{one.id === account.id && (
										<CheckIcon size={14} className="flex-none text-ink" aria-label="Current" />
									)}
								</Menu.LinkItem>
							))}
						</Menu.Group>
						<Menu.Separator className="my-space-xs border-t border-line" />
						<Menu.LinkItem
							render={<Link to="/start" />}
							className="flex cursor-pointer items-center rounded-corner px-space-s py-space-xs text-small text-muted outline-none data-highlighted:bg-raised data-highlighted:text-ink"
						>
							All accounts
						</Menu.LinkItem>
					</Menu.Popup>
				</Menu.Positioner>
			</Menu.Portal>
		</Menu.Root>
	);
}
