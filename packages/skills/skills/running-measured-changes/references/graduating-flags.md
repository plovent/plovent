# Graduating a flag: the winner becomes the code

A shipped variant is not done: the flag and the losing branches are still in
the code. Shipping a variant (`update_experiment`, `action: "ship"`) starts a **soak**: the winner served for 7 days with
its guardrails on (the experiment's `soak` says when it ends). Once it is
over, the `graduation` tool with the flag's `key` answers the plan: its
`value` and `variant`, each check, where the deployed build reads the flag
(`code_references`, sent by `@plovent/vite` with every production build),
a `brief`, and a `pull_request` whose body carries the evidence (lift and
interval, guardrails, the flag's calls these 7 days). Follow the brief:

1. **Refuse what is not yours to clean up.** Any `fail` check holds it: the
   soak not over (a change to the flag after its ship starts it again), a
   guardrail breached in it, another flag that reads this one in its
   conditions, a change request waiting on a person (on the flag or its
   experiment), several answers still, a flag that no longer serves what
   was shipped (turned off, or changed), or the global holdout's round
   holding it (`holdout.status: "held"`: its held people are shown the old
   control until `until`, so the flag and that path stay in the code until
   the round ends). Never change the flag, or rotate the holdout, to make a
   check pass; tell a person.
2. **Read the flag again before you edit** (the `flags` tool with its `key`): at the plan's
   `version`, it gives everyone `value`. Changed since, stop and ask for the
   plan again.
3. **Make the winner the code's own.** A code experiment: at each reference,
   keep the winner's branch, so `useVariant`, `getVariant` and
   `plovent.variant` read as that value and `<Experiment>` becomes that
   variant's children. A slot experiment: the winner's `props` become the
   slot's `Default` props where it is declared; the slot stays. Its images
   (the plan's `assets`) live on the deployment until the code holds them:
   download each from its `url`, commit it where the site keeps its own
   images (`public/`, or imported by the module), and name it in the
   props by `src` in place of `id`, keeping its `w`, `h` and `alt` as they
   are. The alt text is what it shows; never drop it.
4. **Delete the losing branches** and code only they reached. Keep a helper
   other code still calls, and name each one you kept in the pull request.
5. **Run the tests and the build. Read the flag again before you push**:
   changed since, stop.
6. **Open the pull request** with `pull_request.title` and `body` as given,
   your kept helpers filled in. The review is the human checkpoint.
7. **Once it is merged and deployed,** call the `graduation` tool with
   `action: "mark"`. It is allowed once Plovent sees a production build
   without the flag: its references gone from the site's latest production
   manifest. Your pull request's preview build, a build on your machine and
   Storybook's never count, and while a build cannot name a read (a key
   that is not a literal, a wrapper hook, a Vue, Svelte or MDX module that
   reads a flag) none is seen gone: the plan's `code_references.incomplete`
   says which. The flag keeps answering the winner for clients still on an
   old page. 30 days after, with no client asking for it, no flag reading
   it and no build reading it again, `action: "archive"` turns it off and
   keeps it; it is never deleted. Calls are counted from
   `$feature_flag_called` events only (`calls_counted` says so): where a
   server or a site Worker evaluates it without sending one, tell a person
   before archiving. Your archive is judged as turning the flag off is.
   `override` is a person's word, never yours.

The same tool with no `key` lists **stale flags**: one answer, unchanged for
30 days, each with how many places the latest build reads it; those with
dependents, a pending change, a live experiment or soak, or a change in the
last 30 days are `held`, with why. Clean up a stale flag the same way: plan,
pull request, mark.

```http
GET /v0/stale_flags
```
