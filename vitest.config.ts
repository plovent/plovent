import { configDefaults, defineConfig } from "vitest/config";

// Projects because they need different runtimes: the core packages are pure
// and run in node, anything touching a Durable Object has to run in real
// workerd via the Cloudflare pool, and the browser client runs its own tests,
// some of them in jsdom.
export default defineConfig({
	test: {
		projects: [
			{
				resolve: {
					alias: {
						"cloudflare:workers": new URL("./vitest.workers-shim.ts", import.meta.url).pathname,
						"cloudflare:durable-objects": new URL(
							"./vitest.durable-objects-shim.ts",
							import.meta.url,
						).pathname,
					},
				},
				test: {
					name: "core",
					// Node 25 on has a global `localStorage` and `sessionStorage`, undefined without
					// `--localstorage-file`, that hides jsdom's: the tests read the page's own.
					execArgv: ["--no-experimental-webstorage"],
					// These shell out to DuckDB, and a run of every test file at once
					// took one past the default 5 s (6.3 s): slow, not wrong.
					testTimeout: 60_000,
					include: [
						"packages/{schema,wire-posthog,ingest,adapters,query,ai-costs,rollup,iceberg,sql,mcp,flags,replay,error-tracking,hog,destinations,batch-exports,warehouse,library,alerts,modeling,openfeature,evaluations,skills,cli,vite,astro,worker,ui}/src/**/*.test.ts",
						// The API's own tests run in workerd; these need DuckDB, which runs in Node.
						"packages/api/src/**/*.node.test.ts",
						"conformance/**/*.test.ts",
						"scripts/**/*.test.ts",
						// The cost model's bill, against Cloudflare's own figures.
						"bench/src/**/*.test.ts",
						// The dogfood harness's graders and task files; its runs cost model usage, so never here.
						"dogfood/src/**/*.test.ts",
						// The site's pure logic; its components are checked in a browser.
						"apps/site/src/**/*.test.ts",
						// The daily job's object, against a stand-in container.
						"apps/edge-self/src/**/*.test.ts",
						// The example sites, built offline.
						"examples/*.test.ts",
						// The trusted-proxy recipes, run against the deployment's own check.
						"examples/proxies/*.test.ts",
						// The framework recipes' own files, run against Plovent's own /flags and proxy check.
						"examples/recipes/*.test.{ts,tsx}",
					],
					// Its own project below, with the React Native client's core.
					exclude: [...configDefaults.exclude, "conformance/plovent-react-native.test.ts"],
				},
			},
			"conformance/vitest.react-native.config.ts",
			// The daily backup, over real R2 buckets and objects.
			"apps/edge-self/vitest.config.ts",
			"packages/person/vitest.config.ts",
			// The React Native client, with the browser's core as its build takes it in.
			"packages/react-native/vitest.config.ts",
			"packages/api/vitest.config.ts",
			"packages/adapters/vitest.config.ts",
			"packages/group/vitest.config.ts",
			"packages/cookieless/vitest.config.ts",
			"packages/dedupe/vitest.config.ts",
			"packages/lab/vitest.config.ts",
			"packages/lab/vitest.workers.config.ts",
			"packages/rollup/vitest.config.ts",
			"packages/edge/vitest.config.ts",
			"packages/browser/vitest.config.ts",
			"packages/worker/vitest.config.ts",
			"apps/auth/vitest.config.ts",
			// The product UI's components, in jsdom.
			"apps/app/vitest.config.ts",
		],
	},
});
