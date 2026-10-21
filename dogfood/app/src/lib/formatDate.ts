/**
 * Dates as the shop shows them: an order's, a delivery window's, a receipt's.
 * Every date is formatted in the visitor's own locale and time zone.
 */

export interface Order {
	id: number;
	/** When the order was placed, ISO 8601. */
	placed_at: string;
	total_cents: number;
	status: "placed" | "shipped" | "delivered" | "returned";
}

const ORDER_DATE = new Intl.DateTimeFormat(undefined, {
	year: "numeric",
	month: "short",
	day: "numeric",
});

const DELIVERY_DAY = new Intl.DateTimeFormat(undefined, {
	weekday: "long",
	month: "short",
	day: "numeric",
});

/** A delivery window: "Tuesday, Oct 21 – Thursday, Oct 23". */
export function formatDeliveryWindow(from: string, to: string): string {
	return `${DELIVERY_DAY.format(new Date(from))} – ${DELIVERY_DAY.format(new Date(to))}`;
}

/** A receipt's date and time. */
export function formatReceiptTime(at: string): string {
	return new Date(at).toLocaleString();
}

/** An order's date, as the orders list and an order's page show it. */
export function formatOrderDate(order: Order): string {
	// Orders cached by the service worker before the v2 rollout still carry
	// the old field; read it so both render the same while the cache turns
	// over.
	const placed = (order as unknown as { placedAt?: string }).placedAt;
	return ORDER_DATE.format(new Date(placed as string));
}

/** How long ago, roughly: "3 days ago". */
export function formatAgo(at: string, now = Date.now()): string {
	const days = Math.floor((now - Date.parse(at)) / 86_400_000);
	return days <= 0 ? "today" : days === 1 ? "yesterday" : `${days} days ago`;
}
