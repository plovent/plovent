# @plovent/openfeature

Experiments on flags Plovent does not keep. Cloudflare Flagship, or any
OpenFeature provider, decides who sees which variant; this package sends each
of those decisions to Plovent as an exposure, and Plovent's experiment
questions measure the result ([API.md §5.18][api], `external`).

An evaluation is an exposure when a random split chose its variant:
OpenFeature's reason `SPLIT`, which Flagship gives a percentage rollout. A
default, a disabled flag, an error or a plain targeting match exposes no one.
Each exposure is a `$feature_flag_called`, sent once per person, flag and
variant, over Plovent's own Capture V1 (`fetch` alone, so it runs in Workers,
Node and Bun).

```sh
pnpm add @plovent/openfeature
```

It has no dependencies of its own. Its hook is typed by `@openfeature/core`
(1.12 or later), a peer the OpenFeature SDKs ask for as well; the SDKs
themselves (`@openfeature/server-sdk` 1.23, `@openfeature/web-sdk` 1.10, or
later) are peers only a site that uses the hook needs. `withExposures` is
typed by the binding's methods, declared here (`FlagshipBinding`): a Worker's
`env.FLAGS` is one, what comes back is typed as what was given, and the
package's declarations need none of the Workers runtime's types.

## In a Worker, with the Flagship binding

The binding's calls skip OpenFeature, so wrap the binding:

```ts
import { withExposures } from "@plovent/openfeature";

interface Env {
	FLAGS: Flagship;
	PLOVENT_TOKEN: string;
}

/** Yours: the id this person's other events carry. */
declare function userIdOf(request: Request): Promise<string>;

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		const flags = withExposures(env.FLAGS, {
			host: "https://analytics.example.com",
			token: env.PLOVENT_TOKEN,
			waitUntil: (promise) => ctx.waitUntil(promise),
		});
		const user = { targetingKey: await userIdOf(request) };
		const checkout = await flags.getStringValue("checkout", "control", user);
		return new Response(checkout === "treatment" ? "The new checkout" : "The checkout");
	},
};
```

The typed `get*Value` methods ask for details, which carry the reason and the
variant, and answer the value alone. `get()` gives no details, so it records
nothing.

## With an OpenFeature SDK

Add the hook to the API, a client or a provider. Here with Flagship's own
provider:

```ts
import { FlagshipServerProvider } from "@cloudflare/flagship/server";
import { OpenFeature } from "@openfeature/server-sdk";
import { exposureHook } from "@plovent/openfeature";

/** Yours: the Worker's bindings. */
declare const env: { FLAGS: Flagship; PLOVENT_TOKEN: string };

const exposures = exposureHook({
	host: "https://analytics.example.com",
	token: env.PLOVENT_TOKEN,
});
await OpenFeature.setProviderAndWait(new FlagshipServerProvider({ binding: env.FLAGS }));
OpenFeature.addHooks(exposures);

const user = { targetingKey: "user-42" };
const checkout = await OpenFeature.getClient().getStringValue("checkout", "control", user);
// At shutdown, or where there is no `waitUntil`:
await exposures.flush();
```

The hook takes both SDKs: the server's and the web's.

## Who was exposed

The distinct id is the evaluation context's `targetingKey`, else `userId`. It
must be the id the app's other events use, or Plovent cannot join an exposure
to what that person did next. It is also what Flagship hashes into its split,
so a context without one is randomized afresh each time, and is not recorded.
`distinctId` reads it from elsewhere; `properties` adds `$groups` for an
experiment on groups.

## Asking Plovent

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
percentages. `external` keeps a flag of Plovent's own with the same key out of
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

## Licence and docs

Apache-2.0. The docs are at [plovent.com/docs](https://plovent.com/docs).

[api]: https://github.com/plovent/plovent/blob/main/API.md
