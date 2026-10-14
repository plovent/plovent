# @plovent/openfeature

Experiments on flags plovent does not keep. Cloudflare Flagship, or any
OpenFeature provider, decides who sees which variant; this package sends each
of those decisions to plovent as an exposure, and plovent's experiment
questions measure the result (API.md §5.18, `external`).

An evaluation is an exposure when a random split chose its variant:
OpenFeature's reason `SPLIT`, which Flagship gives a percentage rollout. A
default, a disabled flag, an error or a plain targeting match exposes no one.
Each exposure is a `$feature_flag_called`, sent once per person, flag and
variant, over plovent's own Capture V1 (`fetch` alone, so it runs in Workers,
Node and Bun).

## In a Worker, with the Flagship binding

The binding's calls skip OpenFeature, so wrap the binding:

```ts
import { withExposures } from "@plovent/openfeature";

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext) {
		const flags = withExposures(env.FLAGS, {
			host: "https://analytics.example.com",
			token: env.PLOVENT_TOKEN,
			waitUntil: (promise) => ctx.waitUntil(promise),
		});
		const user = { targetingKey: await userIdOf(request) };
		const checkout = await flags.getStringValue("checkout", "control", user);
		// …
	},
};
```

The typed `get*Value` methods ask for details, which carry the reason and the
variant, and answer the value alone. `get()` gives no details, so it records
nothing.

## With an OpenFeature SDK

Add the hook to the API, a client or a provider:

```ts
import { OpenFeature } from "@openfeature/server-sdk";
import { FlagshipServerProvider } from "@cloudflare/flagship/server";
import { exposureHook } from "@plovent/openfeature";

const exposures = exposureHook({ host: "https://analytics.example.com", token: "phc_…" });
await OpenFeature.setProviderAndWait(new FlagshipServerProvider({ binding: env.FLAGS }));
OpenFeature.addHooks(exposures);
// At shutdown, or where there is no `waitUntil`:
await exposures.flush();
```

The hook takes both SDKs: the server's and the web's.

## Who was exposed

The distinct id is the evaluation context's `targetingKey`, else `userId`. It
must be the id the app's other events use, or plovent cannot join an exposure
to what that person did next. It is also what Flagship hashes into its split,
so a context without one is randomized afresh each time, and is not recorded.
`distinctId` reads it from elsewhere; `properties` adds `$groups` for an
experiment on groups.

## Asking plovent

Name the variants, the split, and that the flag is another service's:

```json
{
	"kind": "experiment",
	"flag": "checkout",
	"external": true,
	"variants": ["control", "treatment"],
	"weights": [50, 50],
	"window": { "from": "2026-10-01" },
	"metric": { "type": "funnel", "steps": [{ "event": "purchase" }] }
}
```

`weights` is what the sample-ratio check compares against: give the rollout's
percentages. `external` keeps a flag of plovent's own with the same key out of
the question.

## Options

| Option        | Default                    | What it does                                                     |
| ------------- | -------------------------- | ---------------------------------------------------------------- |
| `host`        | required                   | The deployment, `https://…`                                      |
| `token`       | required                   | The project's token, `phc_…`                                     |
| `client`      | made from the two above    | A `CaptureClient` to share between a hook and a wrapped binding  |
| `waitUntil`   | none                       | A Worker's `ctx.waitUntil`, so sends outlive the response        |
| `fetch`       | the global `fetch`         | A Service Binding's, say                                         |
| `reasons`     | `["SPLIT"]`                | Which OpenFeature reasons are exposures                          |
| `flags`       | every flag                 | Only these flags' evaluations                                    |
| `distinctId`  | `targetingKey`, `userId`   | Who was exposed                                                  |
| `properties`  | none                       | More properties on each exposure                                 |
| `onError`     | none                       | Where a send that failed is reported; nothing is ever thrown     |
