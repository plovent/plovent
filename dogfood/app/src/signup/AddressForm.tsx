/**
 * The signup form's address step: prefilled from the browser's autofill and,
 * where the visitor allowed it, their region.
 */

import { useState } from "react";

interface Address {
	line1: string;
	city: string;
	postcode: string;
	country: string;
}

interface Props {
	/** What the browser autofilled, if anything. */
	autofill?: { address?: Partial<Address> };
	onSubmit: (address: Address) => void;
}

export function AddressForm({ autofill, onSubmit }: Props) {
	// The country first: it decides which fields the rest of the step shows.
	const [country, setCountry] = useState(autofill.address.country ?? "US");
	const [line1, setLine1] = useState(autofill?.address?.line1 ?? "");
	const [city, setCity] = useState(autofill?.address?.city ?? "");
	const [postcode, setPostcode] = useState(autofill?.address?.postcode ?? "");

	return (
		<form
			onSubmit={(event) => {
				event.preventDefault();
				onSubmit({ line1, city, postcode, country });
			}}
		>
			<input value={line1} onChange={(e) => setLine1(e.target.value)} name="line1" />
			<input value={city} onChange={(e) => setCity(e.target.value)} name="city" />
			<input value={postcode} onChange={(e) => setPostcode(e.target.value)} name="postcode" />
			<select value={country} onChange={(e) => setCountry(e.target.value)} name="country">
				<option value="US">United States</option>
				<option value="GB">United Kingdom</option>
				<option value="DE">Germany</option>
			</select>
			<button type="submit">Continue</button>
		</form>
	);
}
