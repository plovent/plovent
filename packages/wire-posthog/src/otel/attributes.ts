/**
 * OTLP attributes as event properties.
 *
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 5a40956369fb2eac8ff4c1569416c9c94715322f: `any_value_to_json` and
 * `attributes_to_map` in rust/capture/src/otel/fan_out.rs. A 64-bit integer
 * becomes a JavaScript number, exact up to 2^53 — past that, PostHog's own
 * ingestion loses the same precision when it parses the event.
 */

import { type AnyValue, type KeyValue, toHex } from "./model.ts";

export function anyValueToJson(value: AnyValue): unknown {
	switch (value.kind) {
		case "string":
		case "bool":
			return value.value;
		case "int":
			return Number(value.value);
		case "double":
			// JSON has no NaN or Infinity.
			return Number.isFinite(value.value) ? value.value : null;
		case "bytes":
			return toHex(value.value);
		case "array":
			return value.values.flatMap((item) => (item === null ? [] : [anyValueToJson(item)]));
		case "kvlist":
			return attributesToMap(value.values);
	}
}

/** Attributes with a value, later keys winning, as PostHog collects them. */
export function attributesToMap(attrs: readonly KeyValue[]): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const kv of attrs) {
		if (kv.value !== null) setOwn(out, kv.key, anyValueToJson(kv.value));
	}
	return out;
}

/**
 * `target[key] = value`, as an own property whatever the key: an attribute
 * named `__proto__` is data, as it is to `JSON.parse`, not a prototype.
 */
export function setOwn(target: Record<string, unknown>, key: string, value: unknown): void {
	if (key === "__proto__") {
		Object.defineProperty(target, key, {
			value,
			enumerable: true,
			writable: true,
			configurable: true,
		});
	} else {
		target[key] = value;
	}
}
