/*
 * Measures the metric-matched fallback faces in src/styles/fonts.css, off the
 * page's own elements at their own settings.
 *
 * Paste into the browser console on the running site (`pnpm dev`, the
 * landing page, webfonts loaded). It prints the @font-face rules to copy into
 * fonts.css. Re-run it whenever a webfont or a fallback face changes: stale
 * metrics are worse than none, because they look deliberate.
 *
 * size-adjust matches advance width, which is what decides line breaks: each
 * role's real text is set once in the webfont and once in the local fallback,
 * at the element's size, weight and case, with letter-spacing left out (it is
 * added equally to both). The ascent, descent and line gap are the webfont's
 * own, divided by size-adjust so they survive the scaling.
 */
void (async () => {
	await document.fonts.ready;
	// Each family's real text, split by weight: a heavier Inter is wider, while
	// Arial only has a regular and a bold, so each band gets its own ratio. The
	// text is the nav's and the hero's, above the fold, which is what shows during
	// the swap; one ratio cannot fit every line on the page, and those are the
	// lines that would visibly jump.
	const roles = [
		{
			face: "Inter Tight Fallback",
			family: "Inter Tight Variable",
			bands: [{ weight: "100 900", local: ["Arial"], min: 0 }],
		},
		{
			face: "Inter Fallback",
			family: "Inter Variable",
			bands: [
				{ weight: "100 449", local: ["Arial"], min: 0 },
				{ weight: "450 549", local: ["Arial"], min: 450 },
				{ weight: "550 900", local: ["Arial Bold", "Arial-BoldMT"], min: 550 },
			],
		},
		{
			face: "JetBrains Mono Fallback",
			family: "JetBrains Mono Variable",
			bands: [{ weight: "100 900", local: ["Courier New", "CourierNewPSMT"], min: 0 }],
		},
	];
	// The text above the fold, as blocks: the widest element whose visible text is
	// all one family, weight and size, so a headline is measured whole, spaces and
	// all, as the lines that would rewrap. Text with no letters (a count) cannot
	// wrap, and is left out; so is text nobody sees. Nothing is found by class,
	// since the classes are Tailwind's.
	const hidden = (el) => el.closest('[aria-hidden="true"], .sr-only');
	const setting = (el) => {
		const cs = getComputedStyle(el);
		return `${cs.fontFamily}|${cs.fontWeight}|${cs.fontSize}`;
	};
	/** The text nodes under an element that anyone sees, spaces between words included. */
	const visible = (el) => {
		const out = [];
		const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
		while (walker.nextNode()) {
			if (!hidden(walker.currentNode.parentElement)) out.push(walker.currentNode);
		}
		return out;
	};
	const words = (nodes) => nodes.filter((node) => node.textContent.trim());
	const settingsUnder = (el) =>
		new Set(words(visible(el)).map((node) => setting(node.parentElement)));
	// Each block, with the element its text is set by: a block's own style may be
	// its container's, not its text's.
	const blocks = new Map();
	for (const root of document.querySelectorAll('header, [aria-labelledby="hero-title"]')) {
		for (const node of words(visible(root))) {
			let el = node.parentElement;
			while (
				el.parentElement &&
				root.contains(el.parentElement) &&
				settingsUnder(el.parentElement).size === 1
			)
				el = el.parentElement;
			const text = visible(el)
				.map((n) => n.textContent)
				.join("");
			if (/\p{L}/u.test(text) && !blocks.has(el)) blocks.set(el, { text, set: node.parentElement });
		}
	}
	const texts = [...blocks.values()];

	const probe = document.createElement("span");
	probe.setAttribute("aria-hidden", "true");
	Object.assign(probe.style, {
		position: "absolute",
		insetBlockStart: "0",
		insetInlineStart: "0",
		visibility: "hidden",
		whiteSpace: "nowrap",
		letterSpacing: "0",
	});
	document.body.append(probe);

	const width = ({ text, set }, family) => {
		const cs = getComputedStyle(set);
		probe.textContent = text.replace(/\s+/g, " ").trim();
		probe.style.fontFamily = family;
		probe.style.fontSize = cs.fontSize;
		probe.style.fontWeight = cs.fontWeight;
		probe.style.fontStyle = cs.fontStyle;
		probe.style.textTransform = cs.textTransform;
		probe.style.fontFeatureSettings = cs.fontFeatureSettings;
		return probe.getBoundingClientRect().width;
	};

	// Measured at 1000px, where whole-pixel rounding costs a tenth of a percent.
	const metrics = (family) => {
		const ctx = document.createElement("canvas").getContext("2d");
		ctx.font = `1000px "${family}"`;
		const m = ctx.measureText("Hg");
		probe.textContent = "Hg";
		Object.assign(probe.style, {
			fontFamily: `"${family}"`,
			fontSize: "1000px",
			lineHeight: "normal",
			fontWeight: "400",
		});
		const lineHeight = probe.getBoundingClientRect().height / 1000;
		probe.style.lineHeight = "";
		const ascent = m.fontBoundingBoxAscent / 1000;
		const descent = m.fontBoundingBoxDescent / 1000;
		return { ascent, descent, lineGap: Math.max(0, lineHeight - ascent - descent) };
	};

	const pct = (n) => `${(n * 100).toFixed(2)}%`;
	const rules = [];
	const report = [];
	for (const role of roles) {
		// Only text actually set in this family.
		const all = texts.filter(({ set }) =>
			getComputedStyle(set).fontFamily.startsWith(`"${role.family}"`),
		);
		const m = metrics(role.family);
		role.bands.forEach((band, i) => {
			const next = role.bands[i + 1]?.min ?? Infinity;
			const elements = all.filter(({ set }) => {
				const w = Number(getComputedStyle(set).fontWeight);
				return w >= band.min && w < next;
			});
			let web = 0;
			let fallback = 0;
			for (const el of elements) {
				web += width(el, `"${role.family}"`);
				fallback += width(el, band.local.map((name) => `"${name}"`).join(", "));
			}
			if (!elements.length || !fallback) return;
			const sizeAdjust = web / fallback;
			report.push({
				face: role.face,
				weight: band.weight,
				elements: elements.length,
				sizeAdjust: pct(sizeAdjust),
				...m,
			});
			rules.push(`@font-face {
	font-family: "${role.face}";
	src: ${band.local.map((name) => `local("${name}")`).join(", ")};
	font-weight: ${band.weight};
	size-adjust: ${pct(sizeAdjust)};
	ascent-override: ${pct(m.ascent / sizeAdjust)};
	descent-override: ${pct(m.descent / sizeAdjust)};
	line-gap-override: ${pct(m.lineGap / sizeAdjust)};
}`);
		});
	}
	probe.remove();
	console.table(report);
	console.log(rules.join("\n"));
	return { report, css: rules.join("\n") };
})();
