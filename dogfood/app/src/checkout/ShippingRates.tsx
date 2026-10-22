/**
 * The checkout's shipping step: the carriers' rates for the cart, from our
 * rates service, which asks each carrier's API in turn.
 */

import { useEffect, useState } from "react";

export interface Rate {
	carrier: string;
	service: string;
	cents: number;
	days: number;
}

interface RatesAnswer {
	rates?: Rate[];
	/** Where no carrier answered: the first carrier's own words. */
	error?: { code: number; message: string };
}

interface Props {
	postcode: string;
	country: string;
	weightGrams: number;
	onChoose: (rate: Rate) => void;
}

export function ShippingRates({ postcode, country, weightGrams, onChoose }: Props) {
	const [rates, setRates] = useState<Rate[] | null>(null);

	useEffect(() => {
		let live = true;
		void loadRates({ postcode, country, weightGrams }).then((found) => {
			if (live) setRates(found);
		});
		return () => {
			live = false;
		};
	}, [postcode, country, weightGrams]);

	if (rates === null) return <p>Finding shipping rates…</p>;
	return (
		<ul>
			{rates.map((rate) => (
				<li key={`${rate.carrier}-${rate.service}`}>
					<button type="button" onClick={() => onChoose(rate)}>
						{rate.carrier} {rate.service}: ${(rate.cents / 100).toFixed(2)}, {rate.days} days
					</button>
				</li>
			))}
		</ul>
	);
}

async function loadRates(cart: { postcode: string; country: string; weightGrams: number }) {
	const response = await fetch(
		`/api/v2/shipping/rates?${new URLSearchParams(Object.entries(cart).map(([k, v]) => [k, String(v)]))}`,
	);
	const answer = (await response.json()) as RatesAnswer;
	if (answer.error) throw new Error(answer.error.message);
	return answer.rates ?? [];
}
