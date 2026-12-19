/**
 * The import graph's rules, checked by `pnpm check` (`depcruise`).
 *
 * The repository's direction is apps → packages, open → never commercial, and
 * inside the site routes → features → components → lib, with no feature
 * reaching into another. A cycle is an error everywhere.
 *
 * What was already broken when a rule arrived is in
 * .dependency-cruiser-known-violations.json, so only new breakage fails. Fix one
 * and regenerate it (`pnpm check:deps:baseline`); never add to it by hand.
 */

/** Tests, their helpers and fixtures: anything here may import what tests need. */
const TESTS =
	"(\\.(test|spec)\\.tsx?$)|(/(__tests__|tests|fixtures)/)|(/vitest\\.workers-shim\\.ts$)";

/** @type {import("dependency-cruiser").IConfiguration} */
export default {
	forbidden: [
		{
			name: "no-circular",
			severity: "error",
			comment:
				"An import cycle leaves module init order to decide what is still undefined. Break it: move what both sides need into a third module. A type-only import vanishes at build time, so a cycle through one is not counted.",
			from: {},
			to: { circular: true, viaOnly: { dependencyTypesNot: ["type-only"] } },
		},
		{
			name: "not-to-unresolvable",
			severity: "error",
			comment:
				"This import resolves to nothing: a typo, a missing file, or a package that isn't installed.",
			from: {},
			// Vite's virtual modules exist only in a build: a plugin makes them. Astro's own
			// (`astro:content`) likewise: its build makes them. React Native and Expo's modules,
			// which `@plovent/react-native` takes from the app it runs in, Metro bundling them
			// there: React Native itself (never installed here; packages/react-native/src/types),
			// and the optional ones, each required in a `try` and gone without where not installed,
			// `@plovent/react-native-replay` among them (an optional peer, linked only in an app).
			to: {
				couldNotResolve: true,
				pathNot:
					"^(?:virtual|astro):|^(?:react-native|expo-router|expo-file-system|expo-application|expo-device|expo-localization|@react-native-async-storage/async-storage|@plovent/react-native-replay)$",
			},
		},
		{
			name: "no-undeclared-dependency",
			severity: "error",
			comment:
				"This package imports an npm package its package.json doesn't list. It works only by accident of hoisting; add it (as catalog:) to the package that imports it.",
			// Vitest's configs, `vitest.workers.config.ts` and `vitest.mangled.config.ts` too, run
			// under the root's vitest.
			from: { pathNot: "(^|/)vitest(\\.workers|\\.mangled)?\\.config\\.ts$" },
			to: {
				dependencyTypes: ["npm-no-pkg", "npm-unknown"],
				// A peer is declared: the site installs it (React, for `@plovent/vite/react`).
				dependencyTypesNot: ["triple-slash-type-reference", "triple-slash-directive", "npm-peer"],
			},
		},
		{
			name: "not-to-dev-dependency",
			severity: "error",
			comment:
				"Shipped code imports a devDependency, which a production install leaves out. Move it to dependencies, or import it from a test.",
			from: { path: "^(apps|packages|commercial)/[^/]+/src/", pathNot: TESTS },
			to: {
				dependencyTypes: ["npm-dev"],
				// A peer the site installs, kept as a devDependency for the package's own tests; and
				// what `@plovent/browser` bundles into its dist (rrweb, fflate), which a site never installs.
				dependencyTypesNot: ["type-only", "type-import", "npm-peer"],
				pathNot: "/node_modules/(@rrweb|fflate)/",
			},
		},
		{
			name: "not-to-test",
			severity: "error",
			comment:
				"Shipped code imports a test, test helper or fixture. Move what it needs out of the test code.",
			from: { pathNot: TESTS },
			to: { path: TESTS },
		},
		{
			name: "open-not-to-commercial",
			severity: "error",
			comment:
				"Open-source code imports commercial/, whose license is proprietary (LICENSING.md). The dependency goes the other way only.",
			from: { path: "^(apps|packages|bench|dogfood|examples|conformance|scripts)/" },
			to: { path: "^commercial/" },
		},
		{
			name: "packages-not-to-apps",
			severity: "error",
			comment: "A package imports an app. Apps are built from packages, never the reverse.",
			from: { path: "^packages/" },
			to: { path: "^apps/" },
		},
		{
			name: "apps-not-to-each-other",
			severity: "error",
			comment: "One app imports another. What both need belongs in a package.",
			from: { path: "^apps/([^/]+)/" },
			to: { path: "^apps/", pathNot: "^apps/$1/" },
		},
		{
			name: "no-relative-cross-package",
			severity: "error",
			comment:
				"A relative import reaches into another package's files. Import it by name (@plovent/…), through what its package.json exports.",
			// Tests may borrow another package's fixtures; shipped code may not reach in.
			from: { path: "^(apps|packages|commercial)/([^/]+)/", pathNot: TESTS },
			to: { path: "^(apps|packages|commercial)/", pathNot: "^$1/$2/", dependencyTypes: ["local"] },
		},

		/* The site: bulletproof-react's direction, routes → features → components → lib. */
		{
			name: "site-shared-not-to-app",
			severity: "error",
			comment:
				"Shared code (src/components, src/lib) imports a feature or a route. Shared code is what features are built from; pass what it needs in as props.",
			from: { path: "^apps/site/src/(components|lib)/" },
			to: { path: "^apps/site/src/(features|routes)/" },
		},
		{
			name: "site-lib-not-to-components",
			severity: "error",
			comment:
				"src/lib imports a component. lib is the floor: plain code that components build on.",
			from: { path: "^apps/site/src/lib/" },
			to: { path: "^apps/site/src/components/" },
		},
		{
			name: "site-primitives-not-to-components",
			severity: "error",
			comment:
				"A layout primitive (src/components/ui) imports another component. Primitives are the bottom of the component layer.",
			from: { path: "^apps/site/src/components/ui/" },
			to: { path: "^apps/site/src/components/", pathNot: "^apps/site/src/components/ui/" },
		},
		{
			name: "site-features-not-to-routes",
			severity: "error",
			comment: "A feature imports a route. Routes compose features, never the reverse.",
			from: { path: "^apps/site/src/features/" },
			to: { path: "^apps/site/src/routes/" },
		},
		{
			name: "site-no-cross-feature",
			severity: "error",
			comment:
				"One feature imports another. Features stay independent: compose them in a route, or move what both need into src/components or src/lib.",
			from: { path: "^apps/site/src/features/([^/]+)/" },
			to: { path: "^apps/site/src/features/", pathNot: "^apps/site/src/features/$1/" },
		},
	],
	options: {
		doNotFollow: { path: ["node_modules", "/dist/"] },
		exclude: {
			path: [
				"/dist/",
				"/\\.wrangler/",
				// Astro's generated types, in a site after a build.
				"/\\.astro/",
				"routeTree\\.gen\\.ts$",
				// Vendored: PostHog's own sources, recorded against, not ours to restructure.
				"^conformance/(corpus|adapters|\\.harness|\\.posthog-js)/",
				"^packages/error-tracking/src/fixtures/",
				// The shop the dogfood tasks' agent reads: a fixture's source, never built or installed.
				"^dogfood/app/",
			],
		},
		// Workers' runtime modules, provided by workerd rather than installed; and the virtual
		// modules `@plovent/vite`'s plugin serves to the builds it is in.
		builtInModules: {
			add: [
				"cloudflare:workers",
				"cloudflare:durable-objects",
				"cloudflare:test",
				"cloudflare:sockets",
				"cloudflare:email",
				"virtual:plovent/client",
				"virtual:plovent/release",
				"virtual:plovent/bootstrap",
				"virtual:plovent/server",
				"virtual:plovent/consent",
				"virtual:plovent/privacy",
			],
		},
		// Type-only imports count for the layer rules: a shared module typed by a feature still depends on it.
		tsPreCompilationDeps: true,
		enhancedResolveOptions: {
			exportsFields: ["exports"],
			// `@plovent/source`: where a site-facing package (vite, astro, worker, openfeature) names its
			// source, ahead of the built declarations its `types` give, so the graph is of the
			// source, and needs no build.
			conditionNames: ["@plovent/source", "import", "require", "node", "default", "types"],
			mainFields: ["module", "main", "types", "typings"],
			extensions: [".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs", ".json"],
		},
		reporterOptions: { text: { highlightFocused: true } },
	},
};
