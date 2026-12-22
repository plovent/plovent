/** Where a recording's thumbnail comes from: this origin's player alone. */

import { expect, test } from "vitest";

import { previewUrl } from "./recording-thumbnail.tsx";

test("a preview is framed from this origin's player, and no other's", () => {
	expect(previewUrl("https://p.example/recordings/a?project=shop", "https://p.example")).toBe(
		"https://p.example/recordings/a?project=shop&preview=1",
	);
	expect(previewUrl("https://p.example/recordings/a", "http://localhost:3300")).toBeNull();
	expect(previewUrl(null, "https://p.example")).toBeNull();
});
