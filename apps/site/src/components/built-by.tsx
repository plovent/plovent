import { PrincipleStash } from "./principle-stash.tsx";

/** The credit: "Built by", then Principle Stash's own lockup, linking to it. */
export function BuiltBy() {
	return (
		<p className="whitespace-nowrap text-small">
			Built by{" "}
			<a
				className="text-body text-ink transition-colors duration-200 ease-gentle hover:text-strong"
				href="https://principlestash.com"
				aria-label="Principle Stash"
			>
				<PrincipleStash />
			</a>
		</p>
	);
}
