import { Experiment, useVariant } from "@plovent/vite/react";
import { createFileRoute } from "@tanstack/react-router";
import { Hero } from "../hero";
import { capture, captureException, useBrowserFlag } from "../plovent";

export const Route = createFileRoute("/")({
	// Rendered from the page's view alone, anyone's shown its variants: a shared cache may keep
	// it, and Plovent's Worker serves it to the next visitor shown the same, their own head added.
	headers: () => ({ "cache-control": "public, s-maxage=300" }),
	component: Home,
});

function Home() {
	// An experiment's variant as the page was rendered with it: the same on the server and in
	// the browser, and nothing reported by reading it.
	const cta = useVariant("signup-cta-test").variant ?? "control";
	// A flag that is no experiment's: the browser's, shown once its flags are had.
	const newPricing = useBrowserFlag("new-pricing");
	const signUp = (label: string) => (
		<button type="button" onClick={() => capture("signed_up", { plan: "pro", cta })}>
			{label}
		</button>
	);
	return (
		<main>
			<h1>Plovent example</h1>
			{/* A slot: the code's props, or a slot experiment's variant of them, shown as the server rendered it. */}
			<Hero headline="Analytics on your own Cloudflare" cta="Start free" price="$9 a month" />
			{/* A boolean flag: the new pricing shows only where it is on. */}
			{newPricing && <p id="new-pricing">New pricing: $9 a month.</p>}
			{/* An experiment: the visitor's branch, its exposure reported once it is shown. */}
			<Experiment
				flag="signup-cta-test"
				variants={{ control: signUp("Sign up"), test: signUp("Start free") }}
			/>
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
