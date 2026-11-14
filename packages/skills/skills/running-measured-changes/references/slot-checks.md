# Reading a slot variant's checks

What `propose_variant` answers, and `slots` with the slot's `key` reads
again, step 3 of the skill's slot variants.

## Poll until final

While `checks.status` is `pending`, call `slots` with the slot's `key`
every 15 s or so and read this variant's `checks`: a render takes about a
minute, and is settled by `pending_until` either way. Do not launch, or
tell the person it passed, while it is pending.

## Read the checks

`checks.status` is the worst of them. A `fail` never launches: fix the
props and propose again with the same `variant`, which replaces it. Read
each `warn`'s `detail` and say in your reason why it is fine, or fix it.

- A `render` warning means the page was not rendered (no browser, no page
  of the slot's, no Worker showing previews, a prerendered page built
  before the variant, the day's renders spent, or the render ran out of
  time): the visual gates did not run, and you cannot launch it; propose
  it again once it can render, or tell the person, whose launch says it
  knows (`acknowledge_unrendered`).
- An `evidence` warning means an id you cited is no evidence Plovent
  computed or still keeps: cite the ids `opportunities` gave you
  ([finding opportunities](finding-opportunities.md)), and propose again.
