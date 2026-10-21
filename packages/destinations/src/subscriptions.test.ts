/**
 * A subscription's destinations (API.md §5.40), plovent's own: PostHog has
 * no internal event for a subscription, which emails images. Who may hear
 * `$subscription_delivered` for a subscription, asked before anything is;
 * which destinations are a subscription's own, deleted with it; and the
 * event heard through an internal destination's compiled filters, saved as
 * the API saves one.
 */

import { describe, expect, it } from "vitest";
import type { FilterContext } from "./filters.ts";
import { saveHogFunction, type StoredHogFunction } from "./hogfunction.ts";
import { templateById } from "./templates/index.ts";
import {
	INSIGHT_ALERT_FIRING,
	listeningDestinations,
	matchInternalEvent,
	SUBSCRIPTION_DELIVERED,
	subscriptionDestinations,
} from "./internal.ts";

const NOW = Date.UTC(2026, 9, 7, 12);
let ids = 0;

/** A function written straight to the store: an internal destination on `$subscription_delivered` unless it says. */
function stored(fields: Record<string, unknown> = {}): StoredHogFunction {
	return {
		id: `0199a3c1-0000-7000-8000-${String(++ids).padStart(12, "0")}`,
		type: "internal_destination",
		name: "Webhook https://hooks.example.com/abc",
		description: "",
		created_at: NOW,
		created_by: null,
		updated_at: NOW,
		enabled: true,
		deleted: false,
		hog: "",
		bytecode: null,
		inputs_schema: [],
		inputs: {},
		encrypted_inputs: null,
		filters: {
			source: "internal-events",
			events: [{ id: SUBSCRIPTION_DELIVERED, type: "events" }],
		},
		mappings: null,
		masking: null,
		icon_url: null,
		template_id: "template-webhook",
		execution_order: null,
		version: 1,
		...fields,
	} as StoredHogFunction;
}

/** Filters naming the event, and these properties. */
const naming = (properties: unknown[], events = [SUBSCRIPTION_DELIVERED]) => ({
	source: "internal-events",
	events: events.map((id) => ({ id, type: "events" })),
	properties,
});

const exactly = (value: unknown) => ({
	key: "subscription_id",
	value,
	operator: "exact",
	type: "event",
});

describe("who may hear a subscription's deliveries", () => {
	it("is every running internal destination naming the event, and this subscription or none", () => {
		const every = stored();
		const this12 = stored({ filters: naming([exactly(12)]) });
		const asText = stored({ filters: naming([exactly("12")]) });
		const inAList = stored({ filters: naming([exactly([11, 12])]) });
		const another = stored({ filters: naming([exactly(13)]) });
		const off = stored({ enabled: false });
		const gone = stored({ deleted: true });
		const onEvents = stored({ type: "destination" });
		const alerts = stored({ filters: naming([], [INSIGHT_ALERT_FIRING]) });
		const heard = listeningDestinations(
			[every, this12, asText, inAList, another, off, gone, onEvents, alerts],
			12,
		);
		expect(heard.map((one) => one.id)).toEqual([every.id, this12.id, asText.id, inAList.id]);
		// Named as a receipt names one: a URL kept as its host.
		expect(heard[0]).toEqual({
			id: every.id,
			name: "Webhook hooks.example.com",
			destination_type: "webhook",
		});
	});

	it("counts one naming the subscription other than exactly: its filters decide", () => {
		const not13 = stored({
			filters: naming([{ key: "subscription_id", value: 13, operator: "is_not", type: "event" }]),
		});
		expect(listeningDestinations([not13], 12).map((one) => one.id)).toEqual([not13.id]);
	});
});

describe("a subscription's own destinations", () => {
	it("are those naming only subscriptions deleted with it, exactly, on or off", () => {
		const its = stored({ filters: naming([exactly(12)]), enabled: false });
		const both = stored({ filters: naming([exactly([12, 13])]) });
		const bothGone = stored({ filters: naming([exactly([12, 14])]) });
		const every = stored();
		const already = stored({ filters: naming([exactly(12)]), deleted: true });
		const other = stored({
			filters: naming([{ key: "subscription_id", value: 12, operator: "is_not", type: "event" }]),
		});
		expect(
			subscriptionDestinations([its, both, bothGone, every, already, other], [12, 14]).map(
				(one) => one.id,
			),
		).toEqual([its.id, bothGone.id]);
	});
});

describe("the event, through a destination saved as the API saves one", () => {
	const FILTERS: FilterContext = { actions: new Map() };
	const saved = (filters: Record<string, unknown>) =>
		saveHogFunction(
			{
				type: "internal_destination",
				enabled: true,
				name: "Webhook",
				hog: "print(event.properties.subscription_id)",
				filters,
			},
			{
				current: null,
				filters: FILTERS,
				template: () => undefined,
				newId: () => `0199a3c1-0000-7000-8000-${String(++ids).padStart(12, "0")}`,
				by: "test",
				now: NOW,
			},
		).fn;

	it("is accepted as an internal event emitted here, and heard where it names the subscription", () => {
		const fn = { ...saved(naming([exactly(12)])), encrypted_inputs: null } as StoredHogFunction;
		const event = (subscription: number) => ({
			event: SUBSCRIPTION_DELIVERED,
			properties: { subscription_id: subscription, resource_type: "insight", insights: [] },
		});
		const context = { name: "p", siteUrl: "https://example.com", now: NOW, uuid: () => "inv" };
		expect(matchInternalEvent("1", event(12), [fn], context).matched.map((one) => one.id)).toEqual([
			fn.id,
		]);
		expect(matchInternalEvent("1", event(13), [fn], context).matched).toEqual([]);
	});
});

describe("a subscription by email", () => {
	it("is an email destination naming it, its message the subscription's notice", () => {
		const { fn } = saveHogFunction(
			{
				type: "internal_destination",
				enabled: true,
				template_id: "template-email",
				filters: naming([exactly(12)]),
				inputs: { email: { value: { to: { email: "team@example.com" } } } },
			},
			{
				current: null,
				filters: { actions: new Map() },
				template: templateById,
				newId: () => `0199a3c1-0000-7000-8000-${String(++ids).padStart(12, "0")}`,
				by: "test",
				now: NOW,
			},
		);
		expect(fn.template_id).toBe("template-email");
		expect(fn.delivery_limits).toEqual({ per_day: 100, per_subject: null });
		expect(fn.inputs.email?.value).toMatchObject({
			to: { email: "team@example.com" },
			subject: "{event.properties.subscription_title}",
			text: expect.stringContaining("event.properties.insights"),
		});
		const heard = listeningDestinations([{ ...fn, encrypted_inputs: null }], 12);
		expect(heard.map((one) => one.destination_type)).toEqual(["email"]);
	});
});
