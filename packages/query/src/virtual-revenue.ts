/**
 * PostHog's virtual properties of a person and a group: their revenue and
 * their MRR now, `$virt_revenue` and `$virt_mrr` (API.md §5.35), which
 * `person-revenue.ts` reads. Apart, so that the filters can name them
 * without reading what they read.
 */

/** PostHog's virtual properties of a person and a group: their revenue and their MRR, now. */
export const VIRTUAL_REVENUE = ["$virt_revenue", "$virt_mrr"] as const;
export type VirtualRevenue = (typeof VIRTUAL_REVENUE)[number];

/** Whether a property's key is one of them. */
export function isVirtualRevenue(key: string): key is VirtualRevenue {
	return (VIRTUAL_REVENUE as readonly string[]).includes(key);
}

/** Which of a person's or group's revenue columns a virtual property reads. */
export const virtualColumn = (key: VirtualRevenue): "revenue" | "mrr" =>
	key === "$virt_revenue" ? "revenue" : "mrr";
