# When frames stay minified

Treat it as one pipeline: build, the files it wrote, the symbol set the
deployment holds, and the frame the page sent. Check them in that order.

To compare files, keep the maps: `plovent({ sourcemaps: { deleteAfterUpload:
false } })`. Delete them again before deploying, or they are served.

From an affected exception, take one minified frame: its `filename`,
`lineno`, `colno`, `function`, `chunk_id`, and any `resolve_failure`.

| Evidence | Likely cause | Next check |
| --- | --- | --- |
| No `chunk_id` on the frame | The page's script came from another build, or Astro inlined it | Compare the served file with the build's; inlined scripts never get one |
| No symbol set with that `ref` | The upload went to another host or project, or the build had no `PLOVENT_API_TOKEN` | The build's log line, `PLOVENT_HOST`, `PLOVENT_PROJECT` |
| `has_uploaded_file: false` | The upload did not finish | The build's warning; the sets left so, below; run it again |
| A `failure_reason` | The deployment could not read the set | Download it (`GET …/symbol_sets/{id}/download`) and compare |
| Resolved, but to the wrong place, or `Token not found` | The served file differs from the uploaded one: something changed it after the build | Compare the served bytes with the build's output |

Sets whose upload never finished:

```http
GET /v0/error_tracking/symbol_sets?status=invalid
```

The fixes, in the order they usually apply:

- Upload from the build that is deployed, not a later rebuild.
- Remove any step that rewrites the built JavaScript after the build.
- Keep `build.sourcemap` unset, or `"hidden"`: `false` and `"inline"` leave
  nothing to upload, and the build says so.
