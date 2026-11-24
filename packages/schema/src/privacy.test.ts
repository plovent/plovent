/**
 * The ad platforms a project's running conversions destinations send to, as
 * the consent banner's question and the privacy notice name them.
 */

import { describe, expect, it } from "vitest";
import { AD_PARTNERS, adPartnersOf, adPartnerTemplatesOf } from "./privacy.ts";

describe("adPartnersOf", () => {
	it("names each running ad destination's platform once, in a fixed order", () => {
		expect(
			adPartnersOf([
				{ template_id: "template-meta-conversions", enabled: true, deleted: false },
				{ template_id: "template-google-conversions", enabled: true, deleted: false },
				{ template_id: "template-meta-conversions", enabled: true, deleted: false },
			]),
		).toEqual(["Google Ads", "Meta"]);
	});

	it("leaves out what does not run, and what is no ad platform", () => {
		expect(
			adPartnerTemplatesOf([
				{ template_id: "template-google-conversions", enabled: false, deleted: false },
				{ template_id: "template-meta-conversions", enabled: true, deleted: true },
				{ template_id: "template-webhook", enabled: true, deleted: false },
				{ enabled: true },
			]),
		).toEqual([]);
	});

	it("has a name for every platform", () => {
		for (const name of Object.values(AD_PARTNERS)) expect(name.trim()).not.toBe("");
	});
});
