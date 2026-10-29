# The Worker's errors in Plovent: connecting Workers Issues

Cloudflare groups the Worker's errors into issues itself. Connected, each
occurrence also lands in Plovent as an event under the visitor and session
the middleware set on its span, beside the session's recording and the
browser's own exceptions. Plovent makes no issues of its own from them.

1. In the Cloudflare dashboard, make an API token on the account with
   **Workers Observability: Read**, and nothing else.
2. Connect the project with it, using a Plovent token that holds
   `project:write`:

   ```json PUT /v0/error_tracking/cloudflare
   { "account_id": "<the account's id: 32 hex characters>", "api_token": "<the Cloudflare token>" }
   ```

   Plovent first asks Cloudflare whether the token reads the account's
   issues, and refuses one that cannot. It keeps the token sealed. The
   answer gives `webhook_url` and, this once, `webhook_secret`. Neither
   secret is answered again: keep them out of tracked files.
3. Under Cloudflare's Notifications, add a webhook destination with that URL
   and that secret, which Cloudflare sends as `cf-webhook-auth`. Its test
   message is answered `200` and recorded nowhere.
4. In Workers Issues, add an automation that notifies that destination. An
   occurrence threshold of 1 sends each new issue.

Each delivery is then recorded once as a `$cloudflare_issue` event. Its
occurrences are read back with the token, and each new one becomes a
`$cloudflare_issue_occurrence` event. Its person is the one the span's
`user.id`, an anonymous id, was merged into, and its session the span's
`session.id`, and it carries the error, the Worker's
version, the Ray ID, the trace id, the status and the URL. They show in an
exception's issue (`cloudflare.server_occurrences`, the same session or
person), in a recording's Cloudflare view, and under
`GET /v0/error_tracking/cloudflare/occurrences?session_id=…`. Guardrails
count them with `$exception`.

`GET /v0/error_tracking/cloudflare` says when Cloudflare last delivered
(`last_delivery_at`) and why a read last failed (`last_error`), such as a
revoked token. Setting it again replaces the token and keeps the secret,
unless a new `webhook_secret` is given. `DELETE` disconnects it, and what it
recorded stays. Cloudflare has not documented these deliveries
yet: Plovent reads them as they were observed on 2026-10-09.
