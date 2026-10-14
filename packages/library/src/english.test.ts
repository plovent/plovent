/**
 * The English full-text search, held to PostgreSQL 15's:
 * - a sample of Snowball's published English vocabulary and stems
 *   (snowball-data's `english/voc.txt` and `output.txt` at `4412ee8`, the
 *   last before the stemmer changed for PostgreSQL 18, which PostgreSQL
 *   15.19 stems all 42,603 words of the same; BSD-3-Clause, Copyright (c)
 *   2001, Dr Martin Porter, Copyright (c) 2004,2005, Richard Boulton, its
 *   text in LICENSES/snowball-data);
 * - the examples in PostgreSQL 15's text search chapter
 *   (`doc/src/sgml/textsearch.sgml`; LICENSES/postgresql);
 * - and the searches PostHog's notebook tests make
 *   (`posthog/api/test/notebooks/test_notebook_filtering.py` at `6e7cc9f`;
 *   MIT, Copyright (c) 2020-2026 PostHog Inc., LICENSES/posthog).
 *
 * Every other expected value is what PostgreSQL 15.19 gave for the same
 * input.
 */

import { describe, expect, it } from "vitest";
import {
	formatTsQuery,
	formatTsVector,
	ftsDocument,
	ftsQuery,
	ftsToken,
	matches,
	parse,
	plainToTsQuery,
	STOP_WORDS,
	stem,
	toTsVector,
} from "./english.ts";

const vector = (text: string) => formatTsVector(toTsVector(text));
const query = (text: string) => formatTsQuery(plainToTsQuery(text));
const tokens = (text: string) => parse(text).map((token) => [token.type, token.text]);

/** "word stem" pairs, whitespace-separated, into [word, stem]s. */
function pairs(text: string): [string, string][] {
	const words = text.split(/\s+/).filter((word) => word !== "");
	const out: [string, string][] = [];
	for (let i = 0; i + 1 < words.length; i += 2) out.push([words[i] ?? "", words[i + 1] ?? ""]);
	return out;
}

/** Every 150th word of snowball-data's `english/voc.txt` at `4412ee8`, from the first, and its line of `output.txt`. */
const SNOWBALL_SAMPLE = `
' ' absolutely absolut accusation accus additionally addit advantageously advantag afraid
afraid airy airi allowance allow amenaide amenaid angers anger antiopa antiopa appertains
appertain archbishop archbishop arranger arrang aspires aspir atoll atol auralia auralia
awhiles awhil balanc balanc barcaroles barcarol bates bate beckoning beckon beholding behold
bennet bennet bett bett biscay biscay blench blench blurt blurt boney boney boulevards
boulevard braved brave brigands brigand bruges bruge bundle bundl buttony buttoni calibans
caliban canst canst carelessly careless castlemouldy castlemouldi celerity celer chamisso
chamisso chased chase chewed chew choppy choppi circumnavigate circumnavig clef clef clowns
clown cogitating cogit combatted combat communications communic comprises compris conejos
conejo conjure conjur constituents constitu contrasting contrast cophias cophia corrupter
corrupt coursed cours crape crape cristal cristal crystal crystal curse curs dais dai dates
date deceivest deceivest deference defer demand demand depository depositori despairingly
despair devon devon digestions digest disappears disappear discriminate discrimin disown
disown distanced distanc divulges divulg doonstairs doonstair dragooning dragoon droopeth
droopeth dunghill dunghil eats eat eglamour eglamour elocution elocut emphasizing emphas
endowment endow enobarbus enobarbus envelope envelop erhear erhear esses ess evokes evok
exemplifying exemplifi explicit explicit eyases eyas fallow fallow fated fate feil feil fibre
fibr fingre fingr flanagan flanagan flood flood fold fold forerunner forerunn forwarding
forward free free froth froth fussily fussili gaols gaol gelded geld ghostly ghost gleaning
glean godless godless govvernor govvernor graveyard graveyard grizzle grizzl guiana guiana
haggards haggard happened happen hatching hatch hearthstone hearthston henchman henchman
highest highest hod hod hooper hooper housemaids housemaid hungerly hunger ici ici imitation
imit impolitic impolit incalculable incalcul indecency indec ineptitude ineptitud ingraft
ingraft insculp insculp intelligible intellig intimidated intimid iodic iodic ivory ivori
jesses jess joyfully joy keech keech kitchin kitchin lachrymatories lachrymatori lanthorn
lanthorn lawfully law leg leg levies levi lillyvick lillyvick livest livest longest longest
loyalist loyalist lxi lxi magnirostris magnirostri mammering mammer marcheth marcheth
massacre massacr meaningless meaningless memoranda memoranda methought methought minas mina
misdeeds misde mmd mmd monomania monomania mortify mortifi muddocks muddock mussels mussel
nasturtions nasturt negative negat nickname nicknam nominations nomin nubian nubian
observaciones observacion officiating offici opinionated opinion orphans orphan outlook
outlook overplus overplus paddling paddl panke pank parles parl patagonians patagonian
peaking peak penitently penit perjuries perjuri pester pester phorbus phorbus pillar pillar
placens placen pleasure pleasur poising pois pop pop postponement postpon prattle prattl
preordained preordain priamus priamus procur procur promptness prompt protested protest
pugstyles pugstyl pursues pursu quasi quasi raa raa randall randal rays ray receipts receipt
rectors rector regaled regal relied reli repair repair reputation reput resteth resteth
reverberation reverber rid rid road road rosa rosa rudiments rudiment sacrifices sacrific
samsons samson sauvages sauvag scentless scentless scrambled scrambl seawards seaward
semblable semblabl serviceably servic shannon shannon shiny shini shrine shrine signing sign
sips sip slanderer slander slugs slug snaps snap soilure soilur soothsay soothsay sparks
spark spinster spinster sprugeon sprugeon stalking stalk stealings steal stipulating stipul
strangle strangl struts strut subsistence subsist sulks sulk supplied suppli svidrigailov
svidrigailov swooning swoon talbotites talbotit tasso tasso tempteth tempteth th th thirdly
third thrust thrust tinamus tinamus tombless tombless towel towel transpired transpir
trickled trickl trowest trowest turkeys turkey tyrannous tyrann unbookish unbookish uncouple
uncoupl undulations undul ungravely ungrav unlook unlook unpretending unpretend unsettles
unsettl untrimmed untrim upstairs upstair valerius valerius vehemency vehem vessels vessel
vindicated vindic voices voic waftage waftag warders warder waxes wax wended wend whipped
whip wigmore wigmor wit wit woolwich woolwich wrestler wrestler yedward yedward zuleikah
zuleikah
`;

/** The vocabulary's words with apostrophes, all of them, and their stems. */
const SNOWBALL_APOSTROPHES = `
' ' '' '' ''' ' 'a 'a 'a' a 'aa aa 'aa' aa 'as as 'as' as 's 's 's' s a' a' a'' a' aa' aa
`;

describe("stem", () => {
	it("stems Snowball's published English vocabulary", () => {
		const sample = pairs(SNOWBALL_SAMPLE);
		expect(sample).toHaveLength(285);
		expect(sample.filter(([word, want]) => stem(word) !== want)).toEqual([]);
	});

	it("drops possessive apostrophes as the vocabulary has it", () => {
		const sample = pairs(SNOWBALL_APOSTROPHES);
		expect(sample).toHaveLength(14);
		expect(sample.filter(([word, want]) => stem(word) !== want)).toEqual([]);
	});

	it("keeps its exceptional forms", () => {
		const exceptions = pairs(`
			skis ski skies sky dying die lying lie tying tie idly idl gently gentl ugly ugli
			early earli only onli singly singl sky sky news news howe howe atlas atlas
			cosmos cosmos bias bias andes andes
			inning inning innings inning outing outing outings outing canning canning
			herring herring earring earring proceed proceed exceed exceed succeed succeed
		`);
		expect(exceptions.filter(([word, want]) => stem(word) !== want)).toEqual([]);
	});

	it("starts R1 after gener-, commun- and arsen-", () => {
		expect(stem("generously")).toBe("generous");
		expect(stem("generate")).toBe("generat");
		expect(stem("communication")).toBe("communic");
		expect(stem("communities")).toBe("communiti");
		expect(stem("arsenal")).toBe("arsenal");
		expect(stem("arsenic")).toBe("arsenic");
	});

	it("takes each step as the algorithm describes it", () => {
		const steps = pairs(`
			caresses caress ponies poni ties tie cries cri gas gas gaps gap kiwis kiwi
			feed feed agreed agre luxuriated luxuri hoped hope hoping hope hopped hop
			hopping hop tanned tan falling fall hissing hiss fizzed fizz failing fail
			filing file motoring motor conflated conflat sized size troubled troubl bled bled
			happy happi crying cri flying fli says say sayings say yes yes youth youth
			boyish boyish relational relat conditional condit rational ration
			vietnamization vietnam predication predic operator oper feudalism feudal
			decisiveness decis hopefulness hope callousness callous formality formal
			sensitivity sensit sensibility sensibl triplicate triplic formative format
			formalize formal electricity electr electrical electr hopeful hope goodness good
			revival reviv allowance allow inference infer airliner airlin gyroscopic gyroscop
			adjustable adjust defensible defens irritant irrit replacement replac
			adjustment adjust dependent depend adoption adopt homologous homolog
			communism communism activate activ angularity angular effective effect
			bowdlerize bowdler probate probat rate rate cease ceas controll control roll roll
		`);
		expect(steps.filter(([word, want]) => stem(word) !== want)).toEqual([]);
	});

	it("leaves a word of one or two letters alone", () => {
		expect(stem("ab")).toBe("ab");
		expect(stem("by")).toBe("by");
		expect(stem("s")).toBe("s");
	});
});

describe("STOP_WORDS", () => {
	it("is english.stop's 127 words", () => {
		expect(STOP_WORDS.size).toBe(127);
		for (const word of "i my a the it s t don up too should now".split(" ")) {
			expect(STOP_WORDS.has(word), word).toBe(true);
		}
		for (const word of "around may neither never ride pony".split(" ")) {
			expect(STOP_WORDS.has(word), word).toBe(false);
		}
	});
});

describe("PostgreSQL's documented examples", () => {
	it("to_tsvector('english', 'a fat  cat sat on a mat - it ate a fat rats')", () => {
		expect(vector("a fat  cat sat on a mat - it ate a fat rats")).toBe(
			"'ate':9 'cat':3 'fat':2,11 'mat':7 'rat':12 'sat':4",
		);
	});

	it("ts_debug('english', 'a fat  cat sat on a mat - it ate a fat rats')", () => {
		expect(tokens("a fat  cat sat on a mat - it ate a fat rats")).toEqual([
			["asciiword", "a"],
			["blank", " "],
			["asciiword", "fat"],
			["blank", "  "],
			["asciiword", "cat"],
			["blank", " "],
			["asciiword", "sat"],
			["blank", " "],
			["asciiword", "on"],
			["blank", " "],
			["asciiword", "a"],
			["blank", " "],
			["asciiword", "mat"],
			["blank", " "],
			["blank", "- "],
			["asciiword", "it"],
			["blank", " "],
			["asciiword", "ate"],
			["blank", " "],
			["asciiword", "a"],
			["blank", " "],
			["asciiword", "fat"],
			["blank", " "],
			["asciiword", "rats"],
		]);
	});

	it("keeps stop words' positions: to_tsvector('english', 'in the list of stop words')", () => {
		expect(vector("in the list of stop words")).toBe("'list':3 'stop':5 'word':6");
	});

	it("plainto_tsquery('english', 'The Fat Rats') and 'The Fat & Rats:C'", () => {
		expect(query("The Fat Rats")).toBe("'fat' & 'rat'");
		expect(query("The Fat & Rats:C")).toBe("'fat' & 'rat' & 'c'");
	});

	it("matches to_tsvector('fat cats ate fat rats') to fat and rat", () => {
		expect(matches(toTsVector("fat cats ate fat rats"), plainToTsQuery("fat rat"))).toBe(true);
	});

	it("ts_lexize('english_stem', …): stars is star, a is a stop word", () => {
		expect(vector("stars")).toBe("'star':1");
		expect(plainToTsQuery("a")).toEqual([]);
	});

	it("ts_parse('default', '123 - a number')", () => {
		expect(tokens("123 - a number")).toEqual([
			["uint", "123"],
			["blank", " "],
			["blank", "- "],
			["asciiword", "a"],
			["blank", " "],
			["asciiword", "number"],
		]);
	});

	it("reads a hyphenated word whole and in parts: ts_debug('foo-bar-beta1')", () => {
		expect(tokens("foo-bar-beta1")).toEqual([
			["numhword", "foo-bar-beta1"],
			["hword_asciipart", "foo"],
			["blank", "-"],
			["hword_asciipart", "bar"],
			["blank", "-"],
			["hword_numpart", "beta1"],
		]);
		expect(vector("foo-bar-beta1")).toBe("'bar':3 'beta1':4 'foo':2 'foo-bar-beta1':1");
	});

	it("reads a URL whole, then its host and path: ts_debug('http://example.com/stuff/index.html')", () => {
		expect(tokens("http://example.com/stuff/index.html")).toEqual([
			["protocol", "http://"],
			["url", "example.com/stuff/index.html"],
			["host", "example.com"],
			["url_path", "/stuff/index.html"],
		]);
		expect(vector("http://example.com/stuff/index.html")).toBe(
			"'/stuff/index.html':3 'example.com':2 'example.com/stuff/index.html':1",
		);
	});

	it("gives each token type's example its type", () => {
		const examples: [string, string][] = [
			["elephant", "asciiword"],
			["mañana", "word"],
			["beta1", "numword"],
			["up-to-date", "asciihword"],
			["lógico-matemática", "hword"],
			["postgresql-beta1", "numhword"],
			["foo@example.com", "email"],
			["/usr/local/foo.txt", "file"],
			["-1.234e56", "sfloat"],
			["-1.234", "float"],
			["-1234", "int"],
			["1234", "uint"],
			["8.3.0", "version"],
			['<a href="dictionaries.html">', "tag"],
			["&amp;", "entity"],
		];
		for (const [example, type] of examples) {
			expect(parse(example)[0], example).toEqual({ type, text: example });
		}
		expect(tokens("postgresql-beta1").slice(1)).toEqual([
			["hword_asciipart", "postgresql"],
			["blank", "-"],
			["hword_numpart", "beta1"],
		]);
		expect(tokens("lógico-matemática").slice(1)).toEqual([
			["hword_part", "lógico"],
			["blank", "-"],
			["hword_part", "matemática"],
		]);
	});

	it("indexes what simple keeps whole and drops tags and entities", () => {
		expect(vector("up-to-date")).toBe("'date':4 'up-to-d':1");
		expect(vector("lógico-matemática")).toBe("'lógico':2 'lógico-matemática':1 'matemática':3");
		expect(vector("foo@example.com /usr/local/foo.txt -1.234e56 8.3.0")).toBe(
			"'-1.234e56':3 '/usr/local/foo.txt':2 '8.3.0':4 'foo@example.com':1",
		);
		expect(vector('<a href="dictionaries.html">&amp;')).toBe("");
	});
});

describe("a notebook's Markdown, as PostgreSQL 15 reads it", () => {
	it("drops a component tag, and reads links, emails and hyphenated words", () => {
		const markdown =
			'# Funnel review\n\nThe <Insight id="abc123" /> shows sign-ups dropping. ' +
			"See https://posthog.com/docs/product-analytics or email jo@example.com.";
		expect(vector(markdown)).toBe(
			"'/docs/product-analytics':12 'drop':8 'email':14 'funnel':1 'jo@example.com':15 " +
				"'posthog.com':11 'posthog.com/docs/product-analytics':10 'review':2 'see':9 'show':4 " +
				"'sign':6 'sign-up':5 'up':7",
		);
		expect(matches(toTsVector(markdown), plainToTsQuery("insight"))).toBe(false);
	});

	it("reads a tag with a JSON prop as words, since braces end a tag", () => {
		expect(vector('<Query query={{"kind":"HogQLQuery"}} />')).toBe(
			"'hogqlqueri':4 'kind':3 'queri':1,2",
		);
	});

	it("splits at apostrophes and commas, and keeps numbers, paths and signs whole", () => {
		expect(vector("it's PostHog's 3.5% of 1,000 users, e.g. v1.2.3 and covid-19")).toBe(
			"'-19':14 '000':8 '1':7 '3.5':5 'covid':13 'e.g':10 'posthog':3 'user':9 'v1.2.3':11",
		);
		expect(tokens("covid-19")).toEqual([
			["asciiword", "covid"],
			["int", "-19"],
		]);
	});

	it("skips script and style bodies and comments", () => {
		expect(
			vector("<script>var hidden = 1</script> shown <style>p { color: red }</style> too"),
		).toBe("'shown':1");
		expect(vector("<!-- a comment --> visible")).toBe("'visibl':1");
	});

	it("stems the whole of a hyphenated word and each part", () => {
		expect(vector("well-known e-mails state-of-the-art")).toBe(
			"'art':11 'e':5 'e-mail':4 'known':3 'mail':6 'state':8 'state-of-the-art':7 'well':2 'well-known':1",
		);
		expect(query("sign-ups")).toBe("'sign-up' & 'sign' & 'up'");
	});

	it("lower-cases other scripts a character at a time", () => {
		expect(vector("Café naïve ΟΔΟΣ Straße İstanbul 中文")).toBe(
			"'café':1 'istanbul':5 'naïv':2 'straße':4 'οδοσ':3 '中文':6",
		);
	});

	it("quotes as PostgreSQL prints", () => {
		expect(vector("http://x.com/it's")).toBe("'/it''s':3 'x.com':2 'x.com/it''s':1");
		expect(query("http://x.com/it's")).toBe("'x.com/it''s' & 'x.com' & '/it''s'");
	});
});

describe("PostHog's notebook search", () => {
	/** Django's `Q(title__search=q) | Q(text_content__search=q)`: the indexes that match. */
	function search(notebooks: { title: string; text: string }[], q: string): number[] {
		const lexemes = plainToTsQuery(q);
		return notebooks.flatMap((notebook, i) =>
			matches(toTsVector(notebook.title), lexemes) || matches(toTsVector(notebook.text), lexemes)
				? [i]
				: [],
		);
	}

	it.each([
		["i ride", [0]],
		["pony", [0]],
		["ponies", [0]],
		["my hobby", [1]],
		["around", [0, 1]],
		["random", []],
	])("test_filters_based_on_title: %s", (q, want) => {
		// Seeded through the ORM, so neither has text_content: only the titles match.
		const notebooks = [
			{ title: "i ride around on a pony", text: "" },
			{ title: "my hobby is to fish around", text: "" },
		];
		expect(search(notebooks, q)).toEqual(want);
	});

	it.each([
		["pony", [0]],
		["pOnY", [0]],
		["ponies", [0]],
		["goat", [1]],
		["ride", [0, 1]],
		["neither", []],
	])("test_filters_based_on_text_content: %s", (q, want) => {
		// Indented into the test above, so PostHog never runs it; its cases still hold.
		const notebooks = [
			{ title: "never matches", text: "you may ride a pony" },
			{ title: "never matches", text: "but may not ride a goat" },
		];
		expect(search(notebooks, q)).toEqual(want);
	});

	it("needs every word, in the title or in the text but not split between them", () => {
		const notebooks = [{ title: "pony", text: "ride" }];
		expect(search(notebooks, "pony ride")).toEqual([]);
		expect(search(notebooks, "ponies")).toEqual([0]);
	});

	it("finds nothing for a query of stop words, or none at all", () => {
		const notebooks = [{ title: "the and of", text: "up" }];
		expect(plainToTsQuery("the and of")).toEqual([]);
		expect(search(notebooks, "the")).toEqual([]);
		expect(search(notebooks, "up")).toEqual([]);
		expect(search(notebooks, "")).toEqual([]);
		expect(matches(toTsVector("anything"), [])).toBe(false);
	});
});

describe("PostgreSQL's limits", () => {
	it("caps positions at 16,383", () => {
		const v = toTsVector(`${"filler ".repeat(16390)}pony`);
		expect(v.get("poni")).toEqual([16383]);
	});

	it("keeps 255 positions of a lexeme", () => {
		const v = toTsVector(`${"rat ".repeat(300)}cat`);
		expect(v.get("rat")).toEqual(Array.from({ length: 255 }, (_, i) => i + 1));
		expect(v.get("cat")).toEqual([301]);
	});

	it("ignores a word of 2,047 bytes or more, without a position", () => {
		expect(toTsVector(`x ${"a".repeat(2046)} y`).get("y")).toEqual([3]);
		expect(vector(`x ${"a".repeat(2047)} y`)).toBe("'x':1 'y':2");
	});

	it("leaves a word over 1,000 bytes unstemmed", () => {
		expect([...toTsVector(`${"ab".repeat(499)}as`).keys()]).toEqual([`${"ab".repeat(499)}a`]);
		expect([...toTsVector(`${"ab".repeat(499)}abs`).keys()]).toEqual([`${"ab".repeat(499)}abs`]);
	});

	it("repeats a query word as plainto_tsquery does", () => {
		expect(query("fat fat rats")).toBe("'fat' & 'fat' & 'rat'");
	});
});

describe("FTS5", () => {
	it("writes a plain lexeme as itself and any other as x and its UTF-8 in hex", () => {
		expect(ftsToken("poni")).toBe("poni");
		expect(ftsToken("beta1")).toBe("beta1");
		expect(ftsToken("1234")).toBe("1234");
		expect(ftsToken("xenon")).toBe("x78656e6f6e");
		expect(ftsToken("well-known")).toBe("x77656c6c2d6b6e6f776e");
		expect(ftsToken("café")).toBe("x636166c3a9");
	});

	it("gives every lexeme its own token of a-z and 0-9", () => {
		const lexemes = [
			...toTsVector(
				"x x0 x30 xx 0 00 a-b ab e.g eg café cafe 中文 http://x.com/it's -19 19 1.5 15 me@example.com",
			).keys(),
		];
		const fts = lexemes.map(ftsToken);
		for (const token of fts) expect(token).toMatch(/^[0-9a-z]+$/);
		expect(new Set(fts).size).toBe(lexemes.length);
	});

	it("stores each lexeme once", () => {
		expect(ftsDocument("i ride around on a pony, ponies ride")).toBe("around poni ride");
		expect(ftsDocument("the")).toBe("");
	});

	it("asks for every query lexeme", () => {
		expect(ftsQuery("ponies")).toBe('"poni"');
		expect(ftsQuery("The fat rats ate fat cats")).toBe('"fat" "rat" "ate" "cat"');
		expect(ftsQuery("well-known")).toBe('"x77656c6c2d6b6e6f776e" "well" "known"');
	});

	it("matches within one column at a time when given columns", () => {
		expect(ftsQuery("pony ride", ["title", "text_content"])).toBe(
			'title : ("poni" "ride") OR text_content : ("poni" "ride")',
		);
		expect(() => ftsQuery("pony", ["title body"])).toThrow();
	});

	it("has no query for stop words alone", () => {
		expect(ftsQuery("the and of")).toBeUndefined();
		expect(ftsQuery("", ["title"])).toBeUndefined();
	});
});
