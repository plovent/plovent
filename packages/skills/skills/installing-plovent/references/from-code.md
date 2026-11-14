# Using it from code

```ts
import { plovent, release } from "virtual:plovent/client";

const client = await plovent; // undefined on a server, and where capture is off
client?.capture("signed_up", { plan: "pro" });
await client?.identify(user.id, { email: user.email });
```

`release` (`{ name, version, commit, branch }`, or null) and
`import.meta.env.PLOVENT_RELEASE` (the version) work on the server too.

Flags, an experiment's variant and errors caught by hand are the client's
extensions, which the plugin installs; `getExtension` finds each by a name
`@plovent/browser` exports, so the site needs it as its own dependency:
`pnpm add @plovent/browser`.

```ts
import { ErrorsExtension } from "@plovent/browser/errors";
import { FeatureFlagsExtension } from "@plovent/browser/flags";

const flags = client?.getExtension(FeatureFlagsExtension);
// At once where flags are loaded (the middleware writes a returning visitor's into the page), and on each change.
flags?.onFeatureFlags(() => {
	flags.isFeatureEnabled("new-pricing"); // true, false, or undefined for no such flag
	flags.getFeatureFlag("signup-cta-test")?.variantKey; // the experiment's variant: "control", "test"
});
client?.getExtension(ErrorsExtension)?.captureException(error, { step: "import" });
```

A read reports the visitor's exposure, `$feature_flag_called`, which an
experiment counts: read a flag where what it decides is shown, not ahead.
Uncaught errors and rejections are captured with no code.

In React, render experiments from the page's view with
`@plovent/vite/react`, not the client: the server renders with the variants
decided for the request and the browser hydrates with the same, so nothing
flickers and nothing mismatches; and as the view names no one, the site's
Worker may keep the page (`Cache-Control: public, s-maxage=…`) and serve it
to the next visitor shown the same variants, their own head added. In
TanStack Start, with `ploventRequest` in `src/start.ts`:

```tsx
// src/routes/__root.tsx
import { PloventProvider, ploventContext } from "@plovent/vite/react";

export const Route = createRootRoute({ beforeLoad: ploventContext, component: Root });

function Root() {
	const { plovent } = Route.useRouteContext();
	return (
		<html lang="en">
			<head>
				<HeadContent />
			</head>
			<body>
				<PloventProvider bootstrap={plovent}>
					<Outlet />
				</PloventProvider>
				<Scripts />
			</body>
		</html>
	);
}
```

```tsx
import { Experiment, getVariant, useVariant } from "@plovent/vite/react";

export const Route = createFileRoute("/")({
	loader: (ctx) => ({ plan: getVariant(ctx, "pricing-test").variant }),
	component: Home,
});

function Home() {
	const { variant, payload } = useVariant("pricing-test"); // reports nothing
	return <Experiment flag="signup-cta-test" variants={{ control: <SignUp />, test: <StartFree /> }} />;
}
```

`<Experiment>` renders the visitor's branch and reports the exposure once
it is shown (`visible` for once it is seen), whichever branch shows the
visitor's variant (`fallback` too, for a variant with no branch of its
own), from the visitor's own decision in the page's head; a flag the view
has no value for shows the `control` branch, or `fallback`, and reports
nothing. The view holds experiments only: a flag that is no experiment's
(a rollout) is read in the browser through the client where it is shown,
or, to render it on the server, named in the root's `beforeLoad: (ctx) =>
ploventContext(ctx, { flags: ["beta-banner"] })`, which reads the visitor's
own flags and so makes the page theirs, never kept for anyone else.
Write each key as a string literal. `pnpm exec plovent types` writes the
project's flags and variants into `src/plovent-flags.d.ts` (with
`PLOVENT_HOST` and a `feature_flag:read` token in `PLOVENT_FLAGS_TOKEN`), so
a wrong key or branch fails the type check; `"jsPlugins":
["@plovent/vite/lint"]` with `"plovent/literal-flag-key": "error"` in
`.oxlintrc.json` refuses a key held in a variable.

In an Astro page rendered on demand, `await
Astro.locals.plovent.variant("hero-test")` gives the same, from the page's
view, and `<Exposure flag="hero-test" />`
(`@plovent/astro/components/Exposure.astro`) reports it where it is shown;
a React island takes `await Astro.locals.plovent.view()` as a prop for its
`<PloventProvider>`. `Astro.locals.plovent.snapshot()` is the visitor's own,
and a page that reads it is never kept for anyone else.

A slot (Generative Slots) is a part of a page a slot experiment may change
within a schema: `defineSlot({ key: "hero", version: 1, schema, locked:
["price"], Default: HeroView })` from `@plovent/vite/react`, rendered with
the code's own props (`<Hero headline="Ship" price="$9" />`); the schema a
Zod 4.2+ object, or Valibot through `toStandardJsonSchema()`. In Astro,
`defineSlot` from `@plovent/astro/slots` in a module of its own, `await
Astro.locals.plovent.slot(hero, props)`, and `<Exposure slot={shown} />`.
The build writes `plovent/slots.json` and sends it with `PLOVENT_API_TOKEN`
(`release:write`: issue it on the `build` template); a refusal fails the build in words: raise `version`
and give `migrate`, end the experiment, or set `PLOVENT_SLOTS_FORCE=1`.

In Astro, a page's `<script>` imports `virtual:plovent/client` the same way.

Options, all optional: `capture: false` to start the client yourself;
`capture.options` for `createPostHog`'s own options (`personProfiles`,
`capturePageview`, `debug`); `sourcemaps: false` to leave maps alone;
`sourcemaps.failOnError` to fail a build whose upload fails; `release` to
name the release.
