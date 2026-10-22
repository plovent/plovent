/**
 * The pricing page: the plans, and the button that starts a free trial on
 * the signup form.
 */

const PLANS = [
	{ name: "Seedling", price: "$0", what: "One plant a month" },
	{ name: "Greenhouse", price: "$12", what: "Three plants a month, free shipping" },
];

export function Pricing() {
	return (
		<main>
			<section className="plans">
				<ul>
					{PLANS.map((plan) => (
						<li key={plan.name}>
							{plan.name}: {plan.price}, {plan.what}
						</li>
					))}
				</ul>
				<a className="cta" href="/signup">
					Start free trial
				</a>
			</section>
		</main>
	);
}
