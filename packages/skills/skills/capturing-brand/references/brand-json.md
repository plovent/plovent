# plovent/brand.json

The brand pack's format, version 1. `plovent brand check` and
`PUT /v0/brand` hold a pack to it alike. A field not listed here is a
problem, so a misspelt field is refused instead of quietly doing nothing.
The pack's version is the SHA-256 of its canonical JSON (keys sorted, no
whitespace), so formatting the file changes nothing. A pack is 256 KiB at
most.

```json
{
  "format": 1,
  "name": "Acme",
  "tokens": {
    "color": {
      "$type": "color",
      "brand": { "$value": { "colorSpace": "srgb", "components": [1, 0.3686, 0.1216], "hex": "#ff5e1f" } },
      "accent": { "$value": "{color.brand}" }
    },
    "radius": { "$type": "dimension", "lg": { "$value": { "value": 0.5, "unit": "rem" } } }
  },
  "components": ["hero", "pricing.cta"],
  "voice": {
    "language": "en",
    "summary": "Plain, warm and specific: numbers over adjectives.",
    "samples": {
      "headline": ["Analytics that live in your Cloudflare account", "Ship it behind a flag, watch it, keep it"],
      "cta": ["Start free", "Read the docs"]
    },
    "do": ["Name the outcome"],
    "dont": ["Exclamation marks"],
    "banned": ["revolutionary", "synergy"],
    "claims": {
      "phrases": ["carbon neutral"],
      "substantiated": [{ "phrase": "SOC 2 Type II certified", "evidence": "https://acme.com/trust" }]
    },
    "reading_level": { "max_grade": 8 }
  },
  "links": { "allow": ["docs.acme.dev", "*.acme.com"] },
  "assets": { "logo": { "kind": "logo", "src": "public/logo.svg", "alt": "Acme" } }
}
```

## Fields

| Field | What | Limits |
| --- | --- | --- |
| `format` | Always `1` | required |
| `name` | The brand's name | 1–100 characters, required |
| `tokens` | A DTCG design tokens document | required; see below |
| `components` | Slot keys the pack covers | 500 at most; letters, digits, `_`, `.`, `-` |
| `voice.language` | BCP 47 tag | `en` unless set |
| `voice.summary` | The voice in a paragraph | 2,000 characters |
| `voice.samples` | Real copy by kind: a slot key or a role | 100 kinds, 20 a kind (5–10 wanted), 2,000 characters each |
| `voice.do`, `voice.dont` | Short habits | 50 each, 500 characters |
| `voice.banned` | Phrases a variant fails for | 500, 200 characters |
| `voice.claims.defaults` | Whether Plovent's own claims list is read | `true` unless `false` |
| `voice.claims.phrases` | More phrases that need substantiation | 500 |
| `voice.claims.substantiated` | `{phrase, evidence}` the brand can back | 200 |
| `voice.reading_level.max_grade` | Flesch–Kincaid grade, 1–20 | English only |
| `links.allow` | Hosts besides the project's own | 200; `host`, `*.domain` or an `http(s)` origin |
| `assets.<name>` | `{kind, src, alt, sha256}` | 100; `kind` one of `logo`, `icon`, `image`, `font`, `other`; `src` a repository path or `https:` URL |
| `$schema`, `$extensions` | Free | |

Warnings, which never refuse a pack: no colour tokens, no voice, fewer than
5 or more than 10 samples of a kind, no logo.

## Tokens

`tokens` is a document of the Design Tokens Community Group's Format Module
2025.10 and Color Module 2025.10, the first stable revisions
(designtokens.org/TR/2025.10):

- An object with `$value` is a token; any other object is a group. A token
  has no children.
- A name never starts with `$`, and never holds `{`, `}` or `.`. `$root` is
  the name of a group's own base token (`spacing.$root`).
- A token's type is its own `$type`, else its alias's, else its nearest
  group's. A token with none is refused: DTCG never guesses it from the
  value.
- `"{color.brand}"` aliases a whole token. `{"$ref": "#/color/brand/$value/components/0"}`
  points anywhere, read from the root of `tokens`. A cycle is refused.
- `$extends: "{button}"` takes a group's tokens, its own winning.
- `color`: `{colorSpace, components, alpha?, hex?}`; the space one of
  `srgb`, `srgb-linear`, `hsl`, `hwb`, `lab`, `lch`, `oklab`, `oklch`,
  `display-p3`, `a98-rgb`, `prophoto-rgb`, `rec2020`, `xyz-d65`, `xyz-d50`;
  three components in its ranges, or `none`; `hex` six digits.
- `dimension`: `{value, unit}`, `px` or `rem`. `duration`: `ms` or `s`.
- `fontFamily`: a name or a list. `fontWeight`: 1–1000 or `thin` …
  `extra-black`. `number`. `cubicBezier`: four numbers, x in 0–1.
- `typography`: `fontFamily`, `fontSize`, `fontWeight`, `letterSpacing`,
  `lineHeight`. `shadow`, `border`, `transition`, `strokeStyle`, `gradient`:
  their references are followed, their shape not checked.
- Deprecated tokens (`$deprecated`) are left out of `enums`, so a new
  variant cannot name them.

## What a variant is linted for

Each finding is `{id, severity, path, detail}`, `severity` `pass`, `warn` or
`fail`, `path` a JSON Pointer into the variant's props:

| Lint | Fails | Warns |
| --- | --- | --- |
| `text_length` | longer than the slot schema's `maxLength`, shorter than `minLength` | copy with no `maxLength` |
| `colour_token` | a colour that names no token (`#f00`, `bg-red-500`, `bg-[#123456]`) | a literal equal to a token's value |
| `link_allowed` | a host neither the project's nor allowed; `javascript:`, `data:` | `http:`; mail to another domain |
| `banned_phrase` | a banned phrase, whole words, any case | |
| `claim_phrase` | | a claim not substantiated |
| `reading_level` | | over `max_grade` |

A colour names a token by its path (`color.brand`), its path under `color`
(`brand`), an alias (`{color.brand}`), a variable (`var(--color-brand)`) or
a Tailwind utility (`bg-brand/80`). Strings the slot's schema enumerates
are the code's own and are not read as copy.
