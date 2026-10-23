import { createFileRoute } from "@tanstack/react-router";
import { capture, captureException, useFlag } from "../plovent";

export const Route = createFileRoute("/")({ component: Home });

function Home() {
	// A boolean flag: the new pricing shows only where it is on.
	const newPricing = useFlag("new-pricing");
	// An experiment's flag: `variantKey` is the variant the visitor was split into.
	const cta = useFlag("signup-cta-test");
	return (
		<main>
			<h1>Plovent example</h1>
			{newPricing?.enabled ? <p id="new-pricing">New pricing: $9 a month.</p> : null}
			<button
				type="button"
				onClick={() => capture("signed_up", { plan: "pro", cta: cta?.variantKey ?? "control" })}
			>
				{cta?.variantKey === "test" ? "Start free" : "Sign up"}
			</button>
			<button
				type="button"
				onClick={() => {
					try {
						JSON.parse("{ not json");
					} catch (error) {
						captureException(error, { step: "import" });
					}
				}}
			>
				Caught error
			</button>
			<button
				type="button"
				onClick={() => {
					throw new Error("Plovent example: an uncaught error");
				}}
			>
				Uncaught error
			</button>
		</main>
	);
}
