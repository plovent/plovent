/**
 * One order's page: what was bought, when, and where it is now.
 */

import { formatOrderDate, type Order } from "../lib/formatDate.ts";

interface Line {
	sku: string;
	name: string;
	quantity: number;
}

interface Props {
	order: Order;
	lines: Line[];
}

const money = (cents: number) => `$${(cents / 100).toFixed(2)}`;

export function OrderDetail({ order, lines }: Props) {
	return (
		<article>
			<header>
				<h1>Order #{order.id}</h1>
				<p>
					Placed {formatOrderDate(order)} · {money(order.total_cents)} · {order.status}
				</p>
			</header>
			<ul>
				{lines.map((line) => (
					<li key={line.sku}>
						{line.quantity} × {line.name}
					</li>
				))}
			</ul>
		</article>
	);
}
