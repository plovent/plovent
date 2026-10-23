/*
 * Ported from PostHog (MIT, (c) PostHog Inc.), commit
 * 524cc47fa90e521e9c3fa65d09bba87c1b5c7e2a:
 * posthog-js packages/core/src/error-tracking/error-properties-builder.parse.spec.ts.
 *
 * Changed for Plovent: upstream counts its own runner's frames (13); this
 * repo's vitest runs at a different depth, so the test holds what the count
 * stood for: the runner's stack is parsed, and its repeated frames collapse.
 */

import { ErrorPropertiesBuilder } from "../../src/errors/error-properties-builder.ts";
import { chromeStackLineParser, createStackParser } from "../../src/errors/parsers/index.ts";
import type { StackFrame } from "../../src/errors/types.ts";

describe("ErrorPropertiesBuilder", () => {
	describe("coerceUnknown", () => {
		const errorPropertiesBuilder = new ErrorPropertiesBuilder(
			[],
			createStackParser("web:javascript", chromeStackLineParser),
			[],
		);

		function parseStack(error: Error): StackFrame[] | undefined {
			const ctx = { skipFirstLines: 1 };
			//@ts-expect-error: testing private method
			const exception = errorPropertiesBuilder.parseStacktrace(
				{
					type: "Error",
					value: "Whatever",
					stack: error.stack,
					synthetic: false,
				},
				ctx,
			);
			return exception.stack;
		}

		it("should parse stacktraces", () => {
			const syntheticError = new Error();
			const frames = parseStack(syntheticError);
			expect(frames).toBeDefined();
			// The test runner calls itself once per nested describe block, and the parser keeps one copy
			// of a repeated frame cycle, so no frame follows a copy of itself.
			expect(frames!.length).toBeGreaterThan(0);
			for (let i = 1; i < frames!.length; i++) {
				const [previous, current] = [frames![i - 1]!, frames![i]!];
				expect(
					previous.filename === current.filename &&
						previous.function === current.function &&
						previous.lineno === current.lineno &&
						previous.colno === current.colno,
				).toBe(false);
			}
		});
	});
});
