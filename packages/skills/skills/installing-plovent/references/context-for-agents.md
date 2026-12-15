# Leave context for the next agent

Installed, the project knows its events' names, not what they mean. Before
you finish, draft what a later agent could not work out from the events
alone, and have the person review it. Ask them; never guess what they can
say:

1. **The site**: what it is or sells, for whom, and what a good week looks
   like.
2. **Its conversions**: the few events that matter, a sign-up, a purchase,
   an upgrade, by the exact names the code captures, and the property that
   tells them apart (`plan`, `amount`). Name new ones as the code's own are
   named; never rename one already captured.
3. **Test accounts**: what marks the team's own traffic beyond local hosts,
   which are left out by default: an email domain, a person property, a
   staging host.
4. **What to trust**: which events and properties the team vouches for, and
   which are noise to hide.

Show the draft as one short message: each event and property with a line
of description, an event's owner, whether to verify or hide it, the
test-account filter, and the project skill below. Once they say so, make
the writes yourself, with the `describe_event` and `describe_property`
tools (the `PATCH` routes below). Verify only what they vouched for:
`verified` is the team's word, and the MCP tools list verified names first.

```json PATCH /v0/events/signed_up
{ "description": "A person made an account: the sign-up funnel's goal", "owner": "Growth", "primary_property": "plan", "verified": true }
```

```json PATCH /v0/properties/event/plan
{ "description": "The plan chosen at sign-up: free, pro or team", "property_type": "String", "verified": true }
```

The test-account filter is the project's setting, and the person's to
write: it needs `project:write`, which the `agent` template leaves out
because it reaches the project's other settings, where consent is asked
and what the privacy notice says among them. Give them the write to make
themselves, and never ask for a token holding that scope. A write replaces
every filter, the default local hosts' among them: read them first (the
`project_settings` tool) and give them back with the new one.

```json PATCH /v0/project/settings
{
  "test_account_filters": [
    { "type": "event", "key": "$host", "operator": "not_regex", "value": "^((.+\\.)?localhost|.+\\.test|127\\.0\\.0\\.1|\\[::1\\]|::1)(:\\d+)?$" },
    { "type": "person", "key": "email", "operator": "not_icontains", "value": "@shop.example" }
  ]
}
```

Then a project skill, which every later agent finds beside Plovent's own,
short, and in the person's words where they gave them, with the
`publish_skill` tool (with `base_version` for a later version):

```json POST /v0/skills
{
  "name": "shop-context",
  "description": "What shop.example is, its conversion events and its test accounts. Read before asking about its data or changing its site.",
  "body": "# shop.example\n\nA store for hand-made ceramics; most buyers come from Instagram.\n\n## Conversions\n\n- `signed_up` (`plan`): an account made.\n- `purchase` (`amount`, `currency`): an order paid.\n\n## Test accounts\n\nEmails at `@shop.example`, and local hosts, are left out of every question.\n"
}
```

**The skill waits for the person's approval.** A skill is guidance every
later agent reads, so one a limited credential writes, the `agent`
template's or a sign-in's without full access, is not made until a person
with full access approves it: the call answers with a change request and
the page to approve it on, which your client may open for them. Show them
that page, say nothing of the skill is read until they approve it, and read
it back after (`change_requests` with its `id` says what came of it). A skill whose text
holds characters a reader cannot see is refused: write it plainly. The
descriptions take effect at once.

Read it back once written: `event_names` and `property_names` answer what
was written, and `skill` (without a name) lists the project's skill. When a later change
adds a conversion event, add it here too.

Then offer to watch a conversion: "Want me to tell you on Slack or Discord, or by
email, when sign-ups drop?" Agreed, set it up yourself with the
`create_alert` tool: a `question` (the conversion's `trend`), a threshold
(`lower` for a drop), and `destinations`, the webhook or addresses they give
you. The alert is made at once; where it sends waits for a person with full
access to approve it on the page its answer names, so show them that link.
Nothing is sent until they approve, and the alert's next firing reaches it.
