/**
 * The cart's shipping quote, behind the `quick-quote` flag: the cheapest
 * rate for the cart's weight to the visitor's country, before checkout.
 */

import { useEffect, useState } from "react";

interface Quote {
	carrier: string;
	/** The cheapest rate. */
	price: { amount: number; currency: string };
}

interface Props {
	country: string;
	weightGrams: number;
}

export function QuickQuote({ country, weightGrams }: Props) {
	const [quote, setQuote] = useState<Quote | null>(null);

	useEffect(() => {
		const asked = new URLSearchParams({ country, grams: String(weightGrams) });
		void fetch(`/api/v2/shipping/quote?${asked}`)
			.then((response) => response.json() as Promise<Quote>)
			.then(setQuote);
	}, [country, weightGrams]);

	if (quote === null) return null;
	// The rates service's cheapest, in the visitor's currency.
	const amount = quote.price.amount;
	return (
		<p>
			Shipping with {quote.carrier} from {amount.toFixed(2)} {quote.price.currency}
		</p>
	);
}
