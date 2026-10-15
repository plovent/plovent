/*
 * The privacy notice helper: where the deployment's notice is, asking for it,
 * and rendering its sections into a page's own markup, escaped.
 */

import {
	fetchPrivacyNotice,
	noticeHtml,
	type PrivacyNotice,
	PrivacyNoticeError,
	privacyNoticeUrl,
} from "../../src/privacy/index.ts";

const NOTICE: PrivacyNotice = {
	title: "Privacy notice for Shop",
	project: { id: "p1", name: "Shop" },
	sections: [
		{
			id: "collected",
			heading: "What is collected",
			paragraphs: [
				"Pages viewed, **without** a cookie until you agree.",
				"- The page's address\n- Your browser's `User-Agent`",
			],
		},
		{ id: "x", heading: "<script>alert(1)</script>", paragraphs: ['a < b & c > d "quoted"'] },
	],
	facts: { collected: ["pageviews"] },
};

describe("the privacy notice", () => {
	it("is at the deployment's /v0/privacy/notice, by the project's token, in a format", () => {
		expect(
			privacyNoticeUrl({ host: "https://plovent.example.com/", projectToken: "phc_a+b" }),
		).toBe("https://plovent.example.com/v0/privacy/notice?token=phc_a%2Bb&format=html");
		expect(
			privacyNoticeUrl({ host: "https://plovent.example.com", projectToken: "phc_x" }, "json"),
		).toBe("https://plovent.example.com/v0/privacy/notice?token=phc_x&format=json");
	});

	it("is fetched as JSON by default, or as HTML or Markdown", async () => {
		const asked: string[] = [];
		const fetch = vi.fn(async (input: RequestInfo | URL) => {
			asked.push(String(input));
			const format = new URL(String(input)).searchParams.get("format");
			return format === "json" ? Response.json(NOTICE) : new Response(`# ${format}`);
		});
		const options = { host: "https://plovent.example.com", projectToken: "phc_x", fetch };
		expect(await fetchPrivacyNotice(options)).toEqual(NOTICE);
		expect(await fetchPrivacyNotice({ ...options, format: "markdown" })).toBe("# markdown");
		expect(asked).toHaveLength(2);
	});

	it("says why there is none: the deployment's status, or the failure", async () => {
		const options = { host: "https://plovent.example.com", projectToken: "phc_x" };
		const missing = fetchPrivacyNotice({
			...options,
			fetch: async () => new Response("no", { status: 404 }),
		});
		await expect(missing).rejects.toBeInstanceOf(PrivacyNoticeError);
		await expect(missing).rejects.toMatchObject({ status: 404 });
		await expect(missing).rejects.toThrow(
			"The deployment at https://plovent.example.com has no project with the token phc_x",
		);
		await expect(
			fetchPrivacyNotice({ ...options, fetch: async () => new Response("", { status: 503 }) }),
		).rejects.toThrow("The deployment at https://plovent.example.com answered 503");
		await expect(
			fetchPrivacyNotice({
				...options,
				fetch: async () => {
					throw new TypeError("offline");
				},
			}),
		).rejects.toThrow("could not be fetched from https://plovent.example.com: offline");
		await expect(
			fetchPrivacyNotice({ ...options, fetch: async () => Response.json({ nope: true }) }),
		).rejects.toThrow(/no sections/);
	});

	it("renders its sections into a page's own markup, escaping what the deployment wrote", () => {
		expect(noticeHtml(NOTICE)).toBe(
			`<section id="collected"><h2>What is collected</h2><p>Pages viewed, <strong>without</strong> a cookie until you agree.</p><ul><li>The page's address</li><li>Your browser's <code>User-Agent</code></li></ul></section>` +
				'<section id="x"><h2>&lt;script&gt;alert(1)&lt;/script&gt;</h2><p>a &lt; b &amp; c &gt; d &quot;quoted&quot;</p></section>',
		);
		expect(noticeHtml(NOTICE, { headingLevel: 3, title: true })).toMatch(
			/^<h1>Privacy notice for Shop<\/h1><section id="collected"><h3>/,
		);
	});

	it("links whoever runs the site's contact, an address or a page, and nothing else", () => {
		const linked = noticeHtml({
			...NOTICE,
			sections: [
				{
					id: "controller",
					heading: "Who runs this site",
					paragraphs: [
						"Reach them at [privacy@shop.example](mailto:privacy@shop.example), [the form](https://shop.example/privacy?a=1&b=2) or [no](javascript:alert(1)).",
					],
				},
			],
		});
		expect(linked).toContain('<a href="mailto:privacy@shop.example">privacy@shop.example</a>');
		expect(linked).toContain('<a href="https://shop.example/privacy?a=1&amp;b=2">the form</a>');
		expect(linked).toContain("[no](javascript:alert(1))");
		expect(linked).not.toContain('href="javascript');
	});
});
