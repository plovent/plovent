/**
 * The Metro config's chunk id module, as Expo's serializer hands a plugin a
 * bundle's first modules and its debug id (`withExpoSerializers.js` and
 * `Chunk.js` in `@expo/metro-config` 58): added after the prelude, once, and
 * only to a native release bundle.
 */

import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import {
	CHUNK_ID_MODULE_PATH,
	chunkIdModule,
	getPloventExpoConfig,
	type MetroModule,
	ploventChunkIdPlugin,
} from "./metro.ts";

const DEBUG_ID = "bfccccb2-e207-453b-a05a-65e3424162ee";
const prelude: MetroModule = { path: "__prelude__" };
const polyfill: MetroModule = { path: "/node_modules/@react-native/js-polyfills/console.js" };
const android = { transformOptions: { platform: "android" } };

describe("the chunk id module", () => {
	it("records the bundle's debug id by its own stack, one line, as a virtual script", () => {
		const module = chunkIdModule(DEBUG_ID);
		const output = (
			module.output as Array<{ type: string; data: { code: string; lineCount: number } }>
		)[0];
		expect(output?.type).toBe("js/script/virtual");
		expect(output?.data.lineCount).toBe(1);
		expect((module.getSource as () => Buffer)().toString()).toBe(output?.data.code);
		const global: Record<string, unknown> = { Error };
		runInNewContext(output?.data.code ?? "", { global });
		const ids = global._ploventChunkIds as Record<string, string>;
		expect(Object.values(ids)).toEqual([DEBUG_ID]);
	});

	it("comes after Metro's prelude, which must stay first", () => {
		const modules = ploventChunkIdPlugin({
			graph: android,
			premodules: [prelude, polyfill],
			debugId: DEBUG_ID,
		});
		expect(modules.map((module) => module.path)).toEqual([
			"__prelude__",
			CHUNK_ID_MODULE_PATH,
			polyfill.path,
		]);
		expect(
			ploventChunkIdPlugin({ graph: android, premodules: [polyfill], debugId: DEBUG_ID }).map(
				(module) => module.path,
			),
		).toEqual([CHUNK_ID_MODULE_PATH, polyfill.path]);
	});

	it("is added once, and never to a web bundle or one with no debug id", () => {
		const once = ploventChunkIdPlugin({ graph: android, premodules: [prelude], debugId: DEBUG_ID });
		expect(
			ploventChunkIdPlugin({ graph: android, premodules: once, debugId: DEBUG_ID }),
		).toHaveLength(2);
		const web = { transformOptions: { platform: "web" } };
		expect(ploventChunkIdPlugin({ graph: web, premodules: [prelude], debugId: DEBUG_ID })).toEqual([
			prelude,
		]);
		expect(ploventChunkIdPlugin({ graph: android, premodules: [prelude] })).toEqual([prelude]);
	});
});

describe("getPloventExpoConfig", () => {
	it("is Expo's config with Plovent's plugin after the app's own", () => {
		const own = () => [];
		const calls: Array<[string, Record<string, unknown> | undefined]> = [];
		const config = getPloventExpoConfig("/app", {
			getDefaultConfig: (root, options) => {
				calls.push([root, options]);
				return { made: true };
			},
			isCSSEnabled: false,
			unstable_beforeAssetSerializationPlugins: [own],
		});
		expect(config).toEqual({ made: true });
		expect(calls).toEqual([
			[
				"/app",
				{
					isCSSEnabled: false,
					unstable_beforeAssetSerializationPlugins: [own, ploventChunkIdPlugin],
				},
			],
		]);
	});

	it("is Expo's config alone where turned off", () => {
		const calls: unknown[] = [];
		getPloventExpoConfig("/app", {
			enabled: false,
			getDefaultConfig: (_root, options) => calls.push(options),
		});
		expect(calls).toEqual([{}]);
	});
});
