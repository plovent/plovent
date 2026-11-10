import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import { blocksOf, Markdown, safeHref } from "./markdown.tsx";

const html = (text: string) => renderToStaticMarkup(<Markdown text={text} />);

describe("Markdown", () => {
	it("reads headings, lists, quotes, code and paragraphs", () => {
		expect(
			blocksOf(
				"# Weekly\n\nRead this\nwith that.\n\n- one\n- two\n1. first\n> said\n```\n# not a heading\n```",
			).map((block) => block.kind),
		).toEqual(["heading", "paragraph", "list", "list", "quote", "code"]);
	});

	it("draws them as elements, a paragraph's lines kept", () => {
		const drawn = html("## Notes\n\nRead **this** and _that_\nwith `code`.\n\n- one\n- two");
		expect(drawn).toContain('<h3 class="text-base font-semibold">Notes</h3>');
		expect(drawn).toContain("Read <strong>this</strong> and <em>that</em><br/>with <code");
		expect(drawn).toContain("<li>one</li><li>two</li>");
	});

	it("never draws HTML a note holds, nor a link a browser would run", () => {
		const drawn = html(
			'<img src=x onerror="alert(1)"> [a](javascript:alert(1)) [b](https://plovent.com)',
		);
		expect(drawn).not.toContain("<img");
		expect(drawn).toContain("&lt;img src=x onerror=&quot;alert(1)&quot;&gt;");
		expect(drawn).not.toContain('href="javascript');
		expect(drawn).toContain("<span>a</span>");
		expect(drawn).toContain(
			'<a href="https://plovent.com" target="_blank" rel="noopener noreferrer"',
		);
		expect(safeHref("mailto:hi@plovent.com")).toBe("mailto:hi@plovent.com");
		expect(safeHref("data:text/html,x")).toBeNull();
	});

	it("keeps snake_case words as they are", () => {
		expect(html("the signed_up_at property")).toContain("the signed_up_at property");
	});
});
