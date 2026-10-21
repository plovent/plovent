/**
 * Text anyone could have written, as plovent hands it to a model or a
 * person's agent: an event's name and properties, a URL, an error's message
 * and frames, what a recording kept. Anyone with a site's public key can
 * send any of it, so what a model reads of it must be what a person
 * reviewing it would see.
 *
 * `visibleText` removes the characters a person cannot see and a model
 * still reads: Unicode tag characters (U+E0000–U+E007F), which spell out
 * ASCII invisibly ("ASCII smuggling"); variation selectors past the one an
 * emoji takes, which can carry a byte each; bidirectional embeddings,
 * overrides and isolates, which reorder what is shown; zero-width and other
 * format characters; and control characters but tab, line feed and carriage
 * return, the C1 controls among them (U+009B is a terminal's CSI). Line and
 * paragraph separators, which JSON leaves unescaped, become line feeds.
 *
 * It keeps what is text: an emoji's ZWJ sequence (👩\u200D💻) and its presentation
 * selector, a zero-width non-joiner between letters (Persian, Indic
 * scripts), and the three subdivision flags that are tag sequences
 * (England, Scotland, Wales). Nothing else is changed: no length is cut, no
 * markup escaped, which are the reader's to choose.
 */

/** What `visibleText` made of a text, and what it took out. */
export interface Visible {
	text: string;
	/** Characters removed or replaced, of every kind. */
	removed: number;
	/**
	 * Of them, the ones whose only use in such text is to hide or reorder
	 * it: tag characters, extra variation selectors, bidirectional
	 * embeddings, overrides and isolates, the invisible operators
	 * (U+2060–U+2064), Hangul fillers and the C1 controls. A count above zero
	 * is worth telling the reader; a stray zero-width space or byte order
	 * mark, common in pasted text, is not counted.
	 */
	hidden: number;
}

/**
 * The characters kept whole, matched first, then the ones removed:
 * 1. a subdivision flag, black flag then `gbeng`, `gbsct` or `gbwls` in tags, then cancel tag;
 * 2. an emoji ZWJ sequence, each part with its modifier or presentation selector;
 * 3. a zero-width non-joiner between letters;
 * 4. one presentation selector (U+FE0E, U+FE0F) after anything but a selector;
 * then the removed: controls but tab, line feed and carriage return; format
 * characters (Cf, which holds tags, bidi, zero-width and the BOM); lone
 * surrogates; variation selectors; the Hangul fillers, blank letters.
 */
const SCAN =
	// oxlint-disable-next-line no-control-regex, no-misleading-character-class -- the controls and selectors are what it finds
	/(\u{1F3F4}\u{E0067}\u{E0062}(?:\u{E0065}\u{E006E}\u{E0067}|\u{E0073}\u{E0063}\u{E0074}|\u{E0077}\u{E006C}\u{E0073})\u{E007F})|(\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\u{FE0F})?(?:\u{200D}\p{Extended_Pictographic}(?:\p{Emoji_Modifier}|\u{FE0F})?)+)|((?<=[\p{L}\p{M}])\u{200C}(?=[\p{L}\p{M}]))|((?<![\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}])[\u{FE0E}\u{FE0F}])|([\u{2028}\u{2029}])|([\u{0}-\u{8}\u{B}\u{C}\u{E}-\u{1F}\u{7F}-\u{9F}]|\p{Cf}|\p{Cs}|[\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}\u{115F}\u{1160}\u{3164}\u{FFA0}])/gu;

/** What the removed characters are hiding, when one of these is among them. */
const HIDING =
	// oxlint-disable-next-line no-control-regex, no-misleading-character-class -- the controls and selectors are what it finds
	/^[\u{E0000}-\u{E007F}\u{E0100}-\u{E01EF}\u{FE00}-\u{FE0F}\u{202A}-\u{202E}\u{2066}-\u{2069}\u{2060}-\u{2064}\u{80}-\u{9F}\u{115F}\u{1160}\u{3164}\u{FFA0}]$/u;

/** A quick look first: most text has none of what `SCAN` matches but emoji, and is returned as it is. */
const ANY =
	// oxlint-disable-next-line no-control-regex, no-misleading-character-class -- the controls and selectors are what it finds
	/[\u{0}-\u{8}\u{B}\u{C}\u{E}-\u{1F}\u{7F}-\u{9F}\u{2028}\u{2029}\u{115F}\u{1160}\u{3164}\u{FFA0}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}]|\p{Cf}|\p{Cs}/u;

/** A text without the characters a person cannot see, and how many it had. */
export function visibleText(text: string): Visible {
	if (!ANY.test(text)) return { text, removed: 0, hidden: 0 };
	let removed = 0;
	let hidden = 0;
	const out = text.replace(
		SCAN,
		(match, flag, sequence, joiner, selector, separator, invisible: string | undefined) => {
			if (flag || sequence || joiner || selector) return match;
			removed += 1;
			if (separator) return "\n";
			if (invisible && HIDING.test(invisible)) hidden += 1;
			return "";
		},
	);
	return { text: out, removed, hidden };
}

/** `visibleText`'s text alone. */
export const visible = (text: string): string => visibleText(text).text;
