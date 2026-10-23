/**
 * The source map engine held to the tests of what it ports: js-source-scopes
 * 0.7.1's `tests/extract.rs`, `tests/integration.rs` and its units,
 * symbolic-sourcemapcache 12.17.2's `tests/integration.rs`, and
 * rust-sourcemap 9.3.2's VLQ and header units, with their fixtures in
 * `fixtures/sourcemaps/` (each project's own, byte for byte). The Hermes and
 * Metro cases are not here: those maps are React Native's.
 */

import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { parseException, resolveExceptions } from "./exceptions.ts";
import type { SourceMapResolver } from "./frames.ts";
import {
	extractScopes,
	lookupScope,
	nameText,
	rustDebugString,
	rustF64,
	scopeIndex,
	ScopeNestingError,
	SourceLines,
} from "./scopes.ts";
import { buildSourceMapCache, lookupLocation, originalScopeNames, rustLines } from "./smcache.ts";
import { decodeSourceMap, SourceMapError, tokenName } from "./sourcemap.ts";
import { locate } from "./symbols.ts";

const fixture = (name: string) =>
	readFileSync(new URL(`./fixtures/sourcemaps/${name}`, import.meta.url).pathname, "utf8");

/** Each scope's name, in the order found: `scope_strs`. */
const names = (src: string) =>
	(extractScopes(src) ?? []).map((scope) => (scope.name ? nameText(scope.name) : null));

describe("extracting scopes (js-source-scopes `tests/extract.rs`)", () => {
	it("extracts_named_fn", () => {
		expect(
			names(`
        function fn_decl() {
            return function fn_expr() {};
        }
        `),
		).toEqual(["fn_decl", "fn_expr"]);
	});

	it("extracts_named_class", () => {
		expect(
			names(`
        class class_decl {
            constructor() {
                return class class_expr {};
            }
        }
        `),
		).toEqual(["new class_decl", "new class_expr"]);
	});

	it("infer_from_decl", () => {
		expect(
			names(`
        var anon_fn = function () {};
        let anon_class = class {};
        const arrow = () => {};
        `),
		).toEqual(["anon_fn", "new anon_class", "arrow"]);
	});

	it("infer_from_assign", () => {
		expect(
			names(`
        assigned_fn = function () {};
        deep.assigned.klass = class {};
        `),
		).toEqual(["assigned_fn", "new deep.assigned.klass"]);
	});

	it("extract_obj_literal", () => {
		expect(
			names(`
        const obj_literal = {
            named_prop: function named_fun() {},
            anon_prop: function () {},
            arrow_prop: () => {},
            method_prop() {},
        };
        `),
		).toEqual([
			"obj_literal.named_fun",
			"obj_literal.anon_prop",
			"obj_literal.arrow_prop",
			"obj_literal.method_prop",
		]);
	});

	it("extract_method_names", () => {
		expect(
			names(`
        class class_decl {
            static static_method() {}
            class_method() {}
            #private_method() {}
        }
        `),
		).toEqual([
			"new class_decl",
			"class_decl.static_method",
			"class_decl.class_method",
			"class_decl.#private_method",
		]);
	});

	it("extract_class_getter_setter", () => {
		expect(
			names(`
      class A {
        get foo() {}
        set foo(x) {}
      }
    `),
		).toEqual(["new A", "get A.foo", "set A.foo"]);
	});

	it("extract_object_getter_setter", () => {
		expect(
			names(`
      a = {
        get foo() {},
        set foo(x) {}
      }
    `),
		).toEqual(["get a.foo", "set a.foo"]);
	});

	it("extract_object_weird_properties", () => {
		expect(
			names(`
      a = {
        ["foo" + 123]() {},
        1.7() {},
        "bar"() {},
        1n() {}
      }
    `),
		).toEqual(["a.<computed>", "a.<1.7>", 'a.<"bar">', "a.<1n>"]);
	});

	it("extract_named_class_expr", () => {
		expect(
			names(`
      a = class B {
         foo() {}
         get bar() {}
      }
    `),
		).toEqual(["new a.B", "a.B.foo", "get a.B.bar"]);
	});

	it("extract_anon_obj_literal", () => {
		expect(
			names(`
         ({
            named_prop: function named_fun() {},
            anon_prop: function () {},
            arrow_prop: () => {},
            method_prop() {},
        });
        `),
		).toEqual([
			"<object>.named_fun",
			"<object>.anon_prop",
			"<object>.arrow_prop",
			"<object>.method_prop",
		]);
	});

	it("extract_empty_function", () => {
		expect(
			names(`
        (function () {
          return () => {};
        })()
        `),
		).toEqual([null, null]);
	});

	it("extract_nested_iife_objects", () => {
		expect(
			names(`
        (function () {})({
          children: (function () {})({
            children: (function () {})({
              onSubmitError () {
                throw new Error('wat')
              }
            })
          })
        })
        `),
		).toEqual([
			null,
			"<object>.children",
			"<object>.children.children",
			"<object>.children.children.onSubmitError",
		]);
	});

	it("extract_computed_properties", () => {
		expect(
			names(`
        Klass.prototype[42] = () => {}
        Klass.prototype["method"] = () => {}
        Klass.prototype[method] = () => {}
        Klass.prototype[1 + 1] = () => {};
        `),
		).toEqual([
			"Klass.prototype[42]",
			'Klass.prototype["method"]',
			"Klass.prototype[method]",
			"Klass.prototype[<computed>]",
		]);
	});

	it("the README's example: ranges and identifier offsets", () => {
		const src = "const arrowFnExpr = (a) => a; function namedFnDecl() {}";
		const scopes = (extractScopes(src) ?? []).map((scope) => [
			[scope.start, scope.end],
			scope.name?.map((c) => [c.text, c.start === undefined ? null : [c.start, c.end]]),
		]);
		expect(scopes).toEqual([
			[[20, 28], [["arrowFnExpr", [6, 17]]]],
			[[30, 55], [["namedFnDecl", [39, 50]]]],
		]);
	});

	it("a source that is no module parses as a script", () => {
		expect(names("with (o) { f = function () {}; }")).toEqual(["f"]);
		expect(extractScopes("function (")).toBeUndefined();
	});
});

describe("the scope index (js-source-scopes `scope_index.rs`)", () => {
	it("invalid_nesting", () => {
		expect(() =>
			scopeIndex([
				{ start: 0, end: 10 },
				{ start: 5, end: 15 },
			]),
		).toThrow(ScopeNestingError);
	});

	it("scope_index", () => {
		const index = scopeIndex([
			{ start: 5, end: 25, name: "parent" },
			{ start: 10, end: 15, name: "child" },
			{ start: 20, end: 25, name: "child2" },
			{ start: 30, end: 50 },
		]);
		const at = (offset: number) => lookupScope(index, offset);
		expect(at(3)).toEqual({ kind: "unknown" });
		expect(at(7)).toEqual({ kind: "named", name: "parent" });
		expect(at(12)).toEqual({ kind: "named", name: "child" });
		expect(at(17)).toEqual({ kind: "named", name: "parent" });
		expect(at(22)).toEqual({ kind: "named", name: "child2" });
		expect(at(25)).toEqual({ kind: "unknown" });
		expect(at(30)).toEqual({ kind: "anonymous" });
		expect(at(50)).toEqual({ kind: "unknown" });
	});
});

describe("the source context (js-source-scopes `source.rs`)", () => {
	it("source_context", () => {
		expect(new SourceLines("").position(0)).toBeUndefined();
		const src = "\n \r\nabc\noh hai";
		const lines = new SourceLines(src);
		expect(lines.position(src.length)).toBeUndefined();
		expect(lines.position(1)).toEqual({ line: 1, column: 0 });
		expect(lines.position(3)).toEqual({ line: 1, column: 2 });
		expect(lines.position(4)).toEqual({ line: 2, column: 0 });
		// UTF-16 columns, as JavaScript counts them.
		expect(new SourceLines("a🤮b").position(3)).toEqual({ line: 0, column: 3 });
	});
});

/** A 1-based line and column as an offset: `position_to_offset`. */
function offsetOf(src: string, line: number, column: number): number {
	let start = 0;
	for (let l = 1; l < line; l++) start = src.indexOf("\n", start) + 1;
	return start + column - 1;
}

/** Each scope with its minified and original names: `resolve_original_scopes`, through the cache's resolver. */
const originalScopes = (minified: string, mapText: string) => originalScopeNames(minified, mapText);

describe("scopes and their original names (js-source-scopes `tests/integration.rs`)", () => {
	it("resolves_scopes_simple", () => {
		expect(
			originalScopes(
				fixture("js-source-scopes/simple/minified.js"),
				fixture("js-source-scopes/simple/minified.js.map"),
			),
		).toEqual([{ range: [0, 14], minified: "t", original: "abcd" }]);
	});

	it("resolves_scope_names", () => {
		const src = fixture("js-source-scopes/trace/sync.mjs");
		const index = scopeIndex(
			(extractScopes(src) ?? []).map((scope) => ({
				start: scope.start,
				end: scope.end,
				...(scope.name && nameText(scope.name) !== "" ? { name: nameText(scope.name) } : {}),
			})),
		);
		const lookup = (l: number, c: number) => lookupScope(index, offsetOf(src, l, c));
		const named = (name: string) => ({ kind: "named", name });
		const anonymous = { kind: "anonymous" };
		expect(lookup(84, 11)).toEqual(named("obj.objectLiteralAnon"));
		expect(lookup(81, 9)).toEqual(named("obj.objectLiteralMethod"));
		expect(lookup(76, 7)).toEqual(named("localReassign"));
		expect(lookup(71, 28)).toEqual(named("Klass.prototype.prototypeMethod"));
		expect(lookup(40, 10)).toEqual(named("BaseKlass.#privateMethod"));
		expect(lookup(36, 24)).toEqual(named("BaseKlass.classCallbackArrow"));
		expect(lookup(65, 34)).toEqual(anonymous);
		expect(lookup(65, 22)).toEqual(named("Klass.classCallbackBound"));
		expect(lookup(65, 5)).toEqual(named("Klass.classCallbackBound"));
		expect(lookup(61, 22)).toEqual(named("Klass.classCallbackSelf"));
		expect(lookup(61, 5)).toEqual(named("Klass.classCallbackSelf"));
		expect(lookup(56, 12)).toEqual(anonymous);
		expect(lookup(55, 22)).toEqual(named("Klass.classMethod"));
		expect(lookup(55, 5)).toEqual(named("Klass.classMethod"));
		expect(lookup(32, 10)).toEqual(named("new BaseKlass"));
		expect(lookup(50, 5)).toEqual(named("new Klass"));
		expect(lookup(46, 5)).toEqual(named("Klass.staticMethod"));
		expect(lookup(22, 17)).toEqual(anonymous);
		expect(lookup(21, 26)).toEqual(anonymous);
		expect(lookup(21, 9)).toEqual(anonymous);
		expect(lookup(19, 24)).toEqual(named("namedImmediateCallback"));
		expect(lookup(19, 7)).toEqual(named("namedImmediateCallback"));
		expect(lookup(17, 22)).toEqual(named("namedDeclaredCallback"));
		expect(lookup(17, 5)).toEqual(named("namedDeclaredCallback"));
		expect(lookup(27, 20)).toEqual(named("arrowFn"));
		expect(lookup(27, 3)).toEqual(named("arrowFn"));
		expect(lookup(12, 3)).toEqual(named("anonFn"));
		expect(lookup(8, 3)).toEqual(named("namedFnExpr"));
		expect(lookup(4, 3)).toEqual(named("namedFn"));
	});

	it("should_not_resolve_mismatch", () => {
		const scopes = originalScopes(
			fixture("js-source-scopes/prototype-chain/minified.js"),
			fixture("js-source-scopes/prototype-chain/minified.js.map"),
		);
		expect(scopes[1]?.original).toBe("Foo.prototype.bar");
	});

	it("should_resolve_exactish", () => {
		const scopes = originalScopes(
			fixture("js-source-scopes/off-by-one/test.min.js"),
			fixture("js-source-scopes/off-by-one/test.map"),
		);
		expect(scopes[2]?.original).toBe("onFailure");
		expect(scopes[3]?.original).toBe("invoke");
		expect(scopes[4]?.original).toBe("test");
	});

	// js-source-scopes 0.7.3 (getsentry/js-source-scopes#33): terser names the
	// `(` after a private method, so the token at the identifier's end is read.
	it("resolves_private_method", () => {
		expect(
			originalScopes(
				fixture("js-source-scopes/private-method/minified.js"),
				fixture("js-source-scopes/private-method/minified.js.map"),
			),
		).toEqual([
			{ range: [7, 225], minified: "new ApiConnector", original: "new ApiConnector" },
			{ range: [56, 142], minified: "ApiConnector.#t", original: "ApiConnector.#makeRequest" },
			{ range: [142, 165], minified: "ApiConnector.#r", original: "ApiConnector.#buildUrl" },
			{ range: [165, 224], minified: "ApiConnector.get", original: "ApiConnector.get" },
		]);
	});

	// js-source-scopes 0.7.2 (getsentry/js-source-scopes#35): TypeScript names
	// the `function` keyword, and the token before the identifier maps to the
	// same place.
	it("should_resolve_name_from_function_keyword_token", () => {
		const scopes = originalScopes(
			fixture("js-source-scopes/ts-function-name/minified.js"),
			fixture("js-source-scopes/ts-function-name/minified.js.map"),
		);
		expect(scopes[0]?.minified).toBe("ab");
		expect(scopes[0]?.original).toBe("initServer");
	});

	// Upstream leaves `a` here: the named token is two back. Plovent's own
	// fallback reads the identifier where the token at `a` maps in the map's
	// `sourcesContent`, and finds `initServer`.
	it("should_resolve_name_from_function_keyword_token_three_segments (Plovent: from the source)", () => {
		const scopes = originalScopes(
			fixture("js-source-scopes/ts-function-name/sentry-repro.js"),
			fixture("js-source-scopes/ts-function-name/sentry-repro.js.map"),
		);
		const fn = scopes.find((scope) => scope.minified === "a");
		expect(fn?.original).toBe("initServer");
	});
});

describe("a Rolldown map, which names nothing (Plovent's own fallback)", () => {
	// `fixtures/sourcemaps/rolldown`: `main.ts` (kept as `main.ts.txt`) built by Vite 8.3.1 (Rolldown,
	// its minifier on, `build.sourcemap: true`); the chunk renamed `index.js`.
	// Its map's `names` is empty, so only `sourcesContent` says what was renamed.
	const minified = fixture("rolldown/index.js");
	const map = fixture("rolldown/index.js.map");

	it("is a map with no names, and the text of its source", () => {
		const decoded = decodeSourceMap(map);
		expect(decoded.names).toEqual([]);
		expect(decoded.sourcesContent[0]).toBe(fixture("rolldown/main.ts.txt"));
	});

	it("names each renamed function and class from the source it maps to", () => {
		const named = originalScopes(minified, map).map(({ minified: m, original }) => [m, original]);
		expect(named).toContainEqual(["e", "checkout"]);
		expect(named).toContainEqual(["t.addItem", "Basket.addItem"]);
		// Vite's own preload helper keeps its names: its source is not in the map.
		expect(named).toContainEqual(["n", "n"]);
	});

	it("resolves a frame in the renamed function to it, as a fingerprint reads it", () => {
		const cache = buildSourceMapCache(minified, map);
		const line = minified.split("\n")[0] as string;
		const location = lookupLocation(cache, 0, line.indexOf("throw Error"));
		expect(location?.file?.name).toBe("../../src/main.ts");
		expect(location?.line).toBe(2);
		expect(location?.scope).toEqual({ kind: "named", name: "checkout" });
		const call = lookupLocation(cache, 0, line.indexOf("e(this)"));
		expect(call?.scope).toEqual({ kind: "named", name: "Basket.addItem" });
	});
});

describe("the source map cache (symbolic-sourcemapcache `tests/integration.rs`)", () => {
	const cacheOf = (minified: string, map: string) =>
		buildSourceMapCache(fixture(`symbolic/${minified}`), fixture(`symbolic/${map}`));
	const lineContents = (location: ReturnType<typeof lookupLocation>) => {
		const source = location?.file?.source;
		if (!source) return undefined;
		// `File::line`: the line with its line break.
		const lines = source.split(/(?<=\n)/u);
		return lines[location.line];
	};

	it("resolves_inlined_function", () => {
		const cache = cacheOf("inlining/module.js", "inlining/module.js.map");
		let sl = lookupLocation(cache, 0, 62);
		expect(sl).toMatchObject({
			file: { name: "../src/app.js" },
			line: 2,
			column: 29,
			scope: { kind: "named", name: "buttonCallback" },
		});
		sl = lookupLocation(cache, 0, 46);
		expect(sl).toMatchObject({
			file: { name: "../src/bar.js" },
			line: 3,
			column: 2,
			scope: { kind: "named", name: "bar" },
			// The *call* has a name, which stands in for the anonymous function's.
			name: "foo",
		});
		sl = lookupLocation(cache, 0, 33);
		expect(sl).toMatchObject({
			file: { name: "../src/foo.js" },
			line: 1,
			column: 8,
			scope: { kind: "anonymous" },
		});
		// No mappings for line 1.
		expect(lookupLocation(cache, 1, 17)).toBeUndefined();
	});

	it("writes_simple_cache", () => {
		const cache = buildSourceMapCache(
			fixture("js-source-scopes/simple/minified.js"),
			fixture("js-source-scopes/simple/minified.js.map"),
		);
		const sl = lookupLocation(cache, 0, 10);
		expect(sl).toMatchObject({
			file: { name: "tests/fixtures/simple/original.js" },
			line: 1,
			column: 9,
			scope: { kind: "named", name: "abcd" },
		});
		expect(lineContents(sl)).toBe("function abcd() {}\n");
	});

	it("resolves_location_from_cache", () => {
		const cache = cacheOf("preact.module.js", "preact.module.js.map");
		const lookup = (l: number, c: number) => lookupLocation(cache, l - 1, c - 1);
		expect(lookup(1, 50)).toMatchObject({
			file: { name: "../src/constants.js" },
			line: 2,
			column: 34,
			scope: { kind: "unknown" },
		});
		expect(lookup(1, 133)).toMatchObject({
			file: { name: "../src/util.js" },
			line: 11,
			column: 22,
			scope: { kind: "named", name: "assign" },
		});
		expect(lookup(1, 482)).toMatchObject({
			file: { name: "../src/create-element.js" },
			line: 39,
			column: 8,
			scope: { kind: "named", name: "createElement" },
		});
		expect(lookup(1, 9780)).toMatchObject({
			file: { name: "../src/component.js" },
			line: 181,
			column: 4,
			scope: { kind: "unknown" },
		});
		expect(lookup(1, 9795)).toMatchObject({
			file: { name: "../src/create-context.js" },
			line: 2,
			column: 11,
			scope: { kind: "unknown" },
		});
	});

	it("missing_source_names", () => {
		const cache = cacheOf("nofiles.js", "nofiles.js.map");
		expect(cache.files).toHaveLength(2);
		const sl = lookupLocation(cache, 0, 38);
		expect(sl?.file).toBe(cache.files[0]);
		expect(sl).toMatchObject({ line: 2, column: 8, scope: { kind: "named", name: "add" } });
		expect(lineContents(sl)).toBe("\treturn a + b; // fôo\n");
	});

	it("missing_source_contents", () => {
		const cache = cacheOf("preact.module.js", "preact-missing-source-contents.module.js.map");
		const files = new Map(cache.files.map((file) => [file.name, file.source]));
		expect(files.size).toBe(12);
		// `null` for util.js and create-element.js, and none at all for catch-error.js.
		for (const name of [
			"../src/util.js",
			"../src/create-element.js",
			"../src/diff/catch-error.js",
		]) {
			expect(files.get(name)).toBeNull();
			files.delete(name);
		}
		for (const contents of files.values()) expect(contents).not.toBeNull();
	});

	it("webpack_scope_lookup", () => {
		const cache = cacheOf("webpack/bundle.js", "webpack/bundle.js.map");
		let sl = lookupLocation(cache, 0, 84);
		expect(sl).toMatchObject({
			file: { name: "webpack:///./foo.js" },
			line: 1,
			column: 8,
			scope: { kind: "named", name: "module.exports" },
		});
		expect(lineContents(sl)).toBe('  throw new Error("wat");\n');
		sl = lookupLocation(cache, 0, 43);
		expect(sl).toMatchObject({
			file: { name: "webpack:///./bar.js" },
			line: 1,
			column: 2,
			scope: { kind: "named", name: "module.exports" },
		});
		expect(lineContents(sl)).toBe("  f();\n");
	});
});

describe("decoding maps (rust-sourcemap)", () => {
	const map = (mappings: string, more: Record<string, unknown> = {}) =>
		JSON.stringify({ version: 3, sources: ["a.js"], names: ["x"], mappings, ...more });

	it("decodes VLQ: `test_vlq_decode`, `test_overflow`", () => {
		const one = decodeSourceMap(map("AAAA"));
		expect([one.dstCol[0], one.srcLine[0], one.srcCol[0]]).toEqual([0, 0, 0]);
		const named = decodeSourceMap(map("GAAIA"));
		expect([named.dstCol[0], named.srcCol[0], tokenName(named, 0)]).toEqual([3, 4, "x"]);
		expect(() => decodeSourceMap(map("00000000000000"))).toThrow(
			new SourceMapError("vlq decode caused an overflow"),
		);
	});

	it("refuses what rust-sourcemap refuses, in its words", () => {
		expect(() => decodeSourceMap(map("AA"))).toThrow("got 2 segments, expected 4 or 5");
		expect(() => decodeSourceMap(map("ACAA"))).toThrow("bad reference to source #1");
		expect(() => decodeSourceMap(map("AAAAC"))).toThrow("bad reference to name #1");
		expect(() => decodeSourceMap(map("g"))).toThrow("leftover cur/shift in vlq decode");
		expect(() => decodeSourceMap("[]")).toThrow(SourceMapError);
		expect(() => decodeSourceMap('{"sources": [1]}')).toThrow("bad json: invalid type");
	});

	it("skips a `)]}'` first line: `test_strip_header`", () => {
		expect(decodeSourceMap(`)]}garbage\r\n${map("AAAA")}`).count).toBe(1);
		expect(() => decodeSourceMap(`)]}'\r${map("AAAA")}`)).toThrow("expected newline");
	});

	it("puts sources under `sourceRoot`, absolute ones excepted", () => {
		const decoded = decodeSourceMap(
			JSON.stringify({
				version: 3,
				sourceRoot: "webpack:///src/",
				sources: ["a.js", "/abs.js", "https://x/y.js", ""],
				mappings: "AAAA",
			}),
		);
		expect(decoded.sources).toEqual([
			"webpack:///src/a.js",
			"/abs.js",
			"https://x/y.js",
			"webpack:///src/",
		]);
	});

	it("flattens an index map, offsetting its sections' first lines", () => {
		const decoded = decodeSourceMap(
			JSON.stringify({
				version: 3,
				sections: [
					{
						offset: { line: 1, column: 10 },
						map: { version: 3, sources: ["b.js"], names: [], mappings: "AAAA;AACA" },
					},
					{
						offset: { line: 0, column: 5 },
						map: {
							version: 3,
							sources: ["a.js"],
							sourcesContent: ["x"],
							names: [],
							mappings: "AAAA",
						},
					},
				],
			}),
		);
		expect(decoded.sources).toEqual(["a.js", "b.js"]);
		expect(decoded.sourcesContent).toEqual(["x", null]);
		expect(Array.from(decoded.dstLine)).toEqual([0, 1, 2]);
		expect(Array.from(decoded.dstCol)).toEqual([5, 10, 0]);
	});
});

describe("Rust's formatting of names' literals", () => {
	it("writes strings as `{:?}` and floats as `{}`", () => {
		expect(rustDebugString('a"b\\c\nd')).toBe('"a\\"b\\\\c\\nd"');
		expect(rustF64(1.7)).toBe("1.7");
		expect(rustF64(1e21)).toBe("1000000000000000000000");
		expect(rustF64(1.5e-7)).toBe("0.00000015");
	});

	it("splits lines as `str::lines` does", () => {
		expect(rustLines("a\r\nb\n")).toEqual(["a", "b"]);
		expect(rustLines("")).toEqual([]);
		expect(rustLines("\n")).toEqual([""]);
	});
});

describe("cymbal's JavaScript frames through a map (`tests/event.rs` at `6e7cc9f`)", () => {
	const gunzipped = (name: string) =>
		new TextDecoder().decode(
			gunzipSync(
				readFileSync(new URL(`./fixtures/sourcemaps/cymbal/${name}`, import.meta.url).pathname),
			),
		);
	const event = (name: string) =>
		(JSON.parse(fixture(`cymbal/${name}`)) as { properties: Record<string, unknown> }).properties;
	const resolved = async (properties: Record<string, unknown>, resolver: SourceMapResolver) => {
		const parsed = parseException("123e4567-e89b-12d3-a456-426614174002", properties);
		if ("error" in parsed) throw new Error(parsed.error);
		return resolveExceptions(parsed.exceptions, resolver);
	};
	const raw = (lineno: number, colno: number) => ({
		chunk_id: "1234",
		colno,
		filename: "main.js",
		function: "onClick",
		in_app: true,
		lineno,
		synthetic: false,
	});

	it("resolves_javascript_with_sourcemaps: monaco's bundle, chunk 1234", async () => {
		const cache = buildSourceMapCache(gunzipped("1234.js.gz"), gunzipped("1234.js.map.gz"));
		const resolver: SourceMapResolver = {
			resolve: async (ref, line0, column) =>
				ref.chunkId === "1234"
					? locate(cache, line0, column)
					: { kind: "other", message: `No sourcemap uploaded for chunk id: ${ref.chunkId}` },
		};
		const [exception] = await resolved(event("javascript_chunk_id.json"), resolver);
		const monaco =
			"../../node_modules/.pnpm/monaco-editor@0.49.0/node_modules/monaco-editor/esm/vs/editor";
		expect(exception?.stacktrace).toEqual({
			type: "resolved",
			frames: [
				{
					raw_id:
						"a95875fcfec1a69333fd83d0ae05bd3606754a0fdfc780a1714603973bb055748391a1f49aa8af42d5aafaaea883819678452d916cb63760c2f1309d47cc1b51/0",
					mangled_name: "onClick",
					line: 98,
					column: 52,
					source: `${monaco}/browser/widget/diffEditor/components/diffEditorViewZones/inlineDiffDeletedCodeMargin.js`,
					in_app: false,
					resolved_name: "<anonymous>",
					lang: "javascript",
					resolved: true,
					synthetic: false,
					suspicious: false,
					junk_drawer: { raw_frame: raw(651, 450) },
				},
				{
					raw_id:
						"297df7e7a72cd11679d8a970ae431a6e43ed068d0131470ad0d4e48e754ae62b19df3e720de7b9b60c04c59eedc6d2390073d7d66c6aa90a71c19e00dac258da/0",
					mangled_name: "onClick",
					line: 296,
					column: 73,
					source: `${monaco}/browser/widget/codeEditor/codeEditorWidget.js`,
					in_app: false,
					resolved_name: "CodeEditorWidget_1.getValue",
					lang: "javascript",
					resolved: true,
					synthetic: false,
					suspicious: false,
					junk_drawer: { raw_frame: raw(104, 57323) },
				},
				{
					raw_id:
						"cceb91e8a17ce28158fe4f61c161f3da3bd47eee7ee58d7433a48bbff1ffaa5c1a8040b46b61658c9840865658d2c711e9f6f3ef52b9ad54e95cc19b1790181c/0",
					mangled_name: "onClick",
					line: 36,
					column: 21,
					source: `${monaco}/common/languages/supports/characterPair.js`,
					in_app: false,
					resolved_name: "init_characterPair",
					lang: "javascript",
					resolved: true,
					synthetic: false,
					suspicious: false,
					junk_drawer: { raw_frame: raw(14, 10) },
				},
			],
		});
	});

	it("handles_missing_sourcemap: nothing uploaded for the chunk", async () => {
		const resolver: SourceMapResolver = {
			resolve: async (ref) => ({
				kind: "other",
				message: `No sourcemap uploaded for chunk id: ${ref.chunkId}`,
			}),
		};
		const [exception] = await resolved(event("javascript_chunk_id_2.json"), resolver);
		const frame = {
			raw_id:
				"4b9c7000c31be8f2264cba6a3bfb52213d7b4fe22a0b8ca56a7294ac7b56c24245825e2453b79bc05288f0cda771ff9aae9559c4db01a162c4d00d59aeefe299/0",
			mangled_name: "onClok",
			line: 123,
			column: 45,
			in_app: true,
			lang: "javascript",
			resolved: false,
			resolve_failure: "No sourcemap uploaded for chunk id: 124",
			synthetic: false,
			suspicious: false,
			junk_drawer: {
				raw_frame: {
					chunk_id: "124",
					colno: 45,
					filename: "main.js",
					function: "onClok",
					in_app: true,
					lineno: 123,
					synthetic: false,
				},
			},
		};
		expect(exception?.stacktrace).toEqual({ type: "resolved", frames: [frame, frame, frame] });
	});
});
