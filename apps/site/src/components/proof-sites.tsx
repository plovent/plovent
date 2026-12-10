import type { ReactNode } from "react";

import { PrincipleStash } from "./principle-stash.tsx";

/**
 * The sites Plovent runs on today, each as the site sets its own name, linking
 * to it. They're the people behind Plovent's own sites, so the list is short
 * and true rather than long.
 */
export function ProofSites({
	onVisit,
	thisPage = "and this page",
}: {
	onVisit?: (site: string, link: HTMLElement) => void;
	/** The last item: this page itself. */
	thisPage?: ReactNode;
}) {
	const link =
		"inline-flex items-center gap-2 text-body text-ink no-underline transition-colors duration-200 ease-gentle hover:text-strong";
	return (
		<ul className="m-0 flex list-none flex-wrap items-center gap-x-8 gap-y-3 p-0">
			<li>
				<a
					className={link}
					href="https://principlestash.com"
					aria-label="Principle Stash"
					data-plovent-no-autocapture={onVisit !== undefined || undefined}
					onClick={(event) => onVisit?.("principlestash.com", event.currentTarget)}
				>
					<PrincipleStash />
				</a>
			</li>
			<li>
				<a
					className={link}
					href="https://cashx.id"
					data-plovent-no-autocapture={onVisit !== undefined || undefined}
					onClick={(event) => onVisit?.("cashx.id", event.currentTarget)}
				>
					<img className="size-6" src="/cashx-mark.webp" alt="" width={24} height={24} />
					<span className="font-display font-medium tracking-head">cashx.id</span>
				</a>
			</li>
			<li>
				<a
					className={link}
					href="https://obrigado.dev"
					data-plovent-no-autocapture={onVisit !== undefined || undefined}
					onClick={(event) => onVisit?.("obrigado.dev", event.currentTarget)}
				>
					<img className="size-6" src="/obrigado-mark.svg" alt="" width={24} height={24} />
					<span className="font-display font-medium tracking-head">obrigado.dev</span>
				</a>
			</li>
			<li>
				<a
					className={link}
					href="https://biochrome.design"
					data-plovent-no-autocapture={onVisit !== undefined || undefined}
					onClick={(event) => onVisit?.("biochrome.design", event.currentTarget)}
				>
					<img className="size-6" src="/biochrome-mark.webp" alt="" width={24} height={24} />
					<span className="font-display font-medium tracking-head">biochrome.design</span>
				</a>
			</li>
			<li className="text-small text-muted">{thisPage}</li>
		</ul>
	);
}
