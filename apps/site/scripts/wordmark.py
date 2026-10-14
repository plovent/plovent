# /// script
# requires-python = ">=3.12"
# dependencies = ["brotli==1.2.0", "fonttools==4.66.0", "uharfbuzz==0.56.2"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
Draws the wordmark: "Plovent" in Inter Tight 500, its o a glass orb holding a sunset.

    uv run apps/site/scripts/wordmark.py

Writes `src/components/wordmark.gen.ts`, the letters and the orb's place that
`logo.tsx` draws, and `public/mark.svg`, the orb itself, which is the favicon
too. Re-run it when the type or the picture changes; it reads Inter Tight from
the site's own `@fontsource-variable` package, so run `pnpm install` first.

## The orb

The orb is the o's height and stands on the baseline with the o's overshoot;
the letters after it move along by the width it adds. Inside it clouds over a
sunset and a sea of cloud are drawn flat, then bent as if seen through a ball
of glass: the middle swells and the rim crowds, so the sky arches over and the
sea of cloud bows beneath. Rain beads on the inside of the glass, as it does on
the hero's window: each drop a small lens with a darker rim, two of them run
with trails of beads behind. The glass goes on top: a darker edge, a bright
rim, a highlight, a glint and a fine line round it.
"""

import io
import math
import random
from itertools import pairwise
from pathlib import Path

import uharfbuzz as hb
from fontTools.pens.boundsPen import BoundsPen
from fontTools.pens.svgPathPen import SVGPathPen
from fontTools.pens.transformPen import TransformPen
from fontTools.ttLib import TTFont

SITE = Path(__file__).resolve().parent.parent
FONT = (
    SITE / "node_modules/@fontsource-variable/inter-tight/files/inter-tight-latin-wght-normal.woff2"
)
WEIGHT = 500
TRACKING = -0.025  # em, the logo's old letter-spacing
MARK_R = 500  # the orb's radius in mark.svg's own units
BEND = 0.7  # how far the glass bends the picture, from none (0) to a full hemisphere (1)

# The sky from the sun's glow up to the zenith.
SKY = [
    (0.0, "#fff1c9"),
    (0.14, "#ffc65c"),
    (0.3, "#ff9a3c"),
    (0.5, "#ff5e1f"),
    (0.72, "#e6306e"),
    (1.0, "#9e1656"),
]


def num(v):
    return str(round(v))


def load():
    """Inter Tight at WEIGHT. HarfBuzz reads TrueType, not WOFF2, so unpack it first."""
    ttf = TTFont(FONT)
    ttf.flavor = None
    data = io.BytesIO()
    ttf.save(data)
    font = hb.Font(hb.Face(hb.Blob(data.getvalue())))
    font.set_variations({"wght": WEIGHT})
    return font


def glyph(font, ch, x):
    """A glyph's path data at x, y down, and its ink's box."""
    gid = font.get_nominal_glyph(ord(ch))
    pen, box = SVGPathPen(None, ntos=num), BoundsPen(None)
    font.draw_glyph_with_pen(gid, TransformPen(pen, (1, 0, 0, -1, x, 0)))
    font.draw_glyph_with_pen(gid, TransformPen(box, (1, 0, 0, -1, x, 0)))
    return pen.getCommands(), box.bounds


def layout(font, text):
    buf = hb.Buffer()
    buf.add_str(text)
    buf.guess_segment_properties()
    hb.shape(font, buf, {"kern": True})
    x, out = 0.0, []
    for info, pos in zip(buf.glyph_infos, buf.glyph_positions, strict=True):
        out.append((text[info.cluster], x))
        x += pos.x_advance + TRACKING * font.face.upem
    return out


def steps(a, b, n):
    return [a + (b - a) * i / (n - 1) for i in range(n)]


def mix(a, b, t):
    ca = [int(a[i : i + 2], 16) for i in (1, 3, 5)]
    cb = [int(b[i : i + 2], 16) for i in (1, 3, 5)]
    return "#" + "".join(f"{round(x + (y - x) * t):02x}" for x, y in zip(ca, cb, strict=True))


def sky(t):
    for (t0, c0), (t1, c1) in pairwise(SKY):
        if t <= t1:
            return mix(c0, c1, (t - t0) / (t1 - t0))
    return SKY[-1][1]


class Lens:
    """A picture drawn flat in [-1, 1]², y up, seen through a ball of glass of radius r."""

    def __init__(self, r):
        self.r = r

    def see(self, u, v):
        d = math.hypot(u, v)
        if d < 1e-9:
            return 0.0, 0.0
        # Through the glass a point d out lands at sin(d·π/2): magnified at the middle,
        # crowded at the rim. Past the rim nothing shows, so it is only kept in order.
        bent = math.sin(d * math.pi / 2) if d <= 1 else 1 + (d - 1) * 0.08
        s = ((1 - BEND) * d + BEND * bent) / d
        return self.r * u * s, -self.r * v * s

    def trace(self, pts):
        """Path data through the bent points: a move, then each step relative to the last."""
        seen = [(round(x), round(y)) for x, y in (self.see(u, v) for u, v in pts)]
        (x, y), rest = seen[0], seen[1:]
        moves = []
        for nx, ny in rest:
            moves.append(f"{nx - x} {ny - y}")
            x, y = nx, ny
        return f"M{seen[0][0]} {seen[0][1]}l" + " ".join(moves)

    def poly(self, pts):
        return self.trace(pts) + "z"

    def ellipse(self, u, v, rx, ry, n=22):
        turns = [2 * math.pi * i / n for i in range(n)]
        return self.poly([(u + rx * math.cos(a), v + ry * math.sin(a)) for a in turns])

    def circle(self, u, v, rad, n=22):
        return self.ellipse(u, v, rad, rad, n)

    def band(self, top, bottom, n=32):
        us = steps(-1.3, 1.3, n)
        return self.poly([(u, top) for u in us] + [(u, bottom) for u in reversed(us)])

    def line(self, a, b, n=6):
        return self.trace(
            [(a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t) for t in steps(0, 1, n)]
        )


def cumulus(lens, puffs, base, shade, body, crown):
    """A cloud of puffs on a flat base: a rose underside, a peach body, and a crown lit by
    the sky above."""
    left = min(u - r for u, _, r in puffs) + 0.04
    right = max(u + r for u, _, r in puffs) - 0.04
    depth = 0.7 * max(r for _, _, r in puffs)
    out = []
    for dv, fill in ((-0.05, shade), (0.0, body)):
        shapes = [lens.circle(u, v + dv, r) for u, v, r in puffs]
        foot = [(left, base + dv), (right, base + dv)]
        shapes.append(lens.poly(foot + [(right, base + dv + depth), (left, base + dv + depth)]))
        out.append(f'<path fill="{fill}" d="{"".join(shapes)}"/>')
    # The light rounds into the body rather than sitting on it.
    lit = "".join(lens.circle(u - 0.03, v + 0.05, r * 0.62) for u, v, r in puffs)
    out.append(f'<path fill="{crown}" filter="url(#puff)" d="{lit}"/>')
    return "".join(out)


def bank(lens, key, v, count, rmin, rmax, top, foot, crest, seed):
    """A bank of the sea of cloud: irregular puffs over a solid body, lit at the crest.
    Returns its gradient and its shapes."""
    rnd = random.Random(seed)
    puffs = [
        (u + rnd.uniform(-0.06, 0.06), v + rnd.uniform(-0.05, 0.05), rnd.uniform(rmin, rmax))
        for u in steps(-1.25, 1.25, count)
    ]
    us = steps(-1.35, 1.35, 30)
    body = lens.poly([(u, v) for u in us] + [(u, -1.5) for u in reversed(us)])
    lit = "".join(lens.circle(u - 0.012, w + 0.022, r, 24) for u, w, r in puffs)
    shapes = "".join(lens.circle(u, w, r, 24) for u, w, r in puffs) + body
    y0, y1 = lens.see(0, v + rmax)[1], lens.see(0, v - 0.3)[1]
    gradient = (
        f'<linearGradient id="{key}" gradientUnits="userSpaceOnUse" '
        f'x1="0" y1="{num(y0)}" x2="0" y2="{num(y1)}">'
        f'<stop stop-color="{top}"/><stop offset="1" stop-color="{foot}"/></linearGradient>'
    )
    return gradient, f'<path fill="{crest}" d="{lit}"/><path fill="url(#{key})" d="{shapes}"/>'


# Rain on the inside of the glass, as on the hero's window: (x, y, radius) on the orb's
# face, from -1 to 1 with y down. The first two have run, and left trails of beads.
DROPS = [
    (0.36, 0.2, 0.085),
    (-0.2, 0.58, 0.075),
    (-0.46, 0.3, 0.066),
    (0.1, -0.6, 0.058),
    (0.62, -0.14, 0.05),
    (-0.7, -0.2, 0.045),
    (0.32, 0.66, 0.054),
    (-0.04, -0.1, 0.04),
    (0.58, 0.46, 0.042),
    (-0.62, 0.6, 0.036),
]
RUNNING = 2


def rain(r):
    """Each drop a small lens: the view through it upside down, darker at its rim, a shadow
    beneath and a glint up and to the left; a mist of fine beads between them."""
    rnd = random.Random(5)
    out = []

    def drop(x, y, size):
        # The glass curves away toward the orb's rim, so drops there look smaller.
        size *= math.sqrt(max(0.25, 1 - x * x - y * y))
        cx, cy, d = x * r, y * r, size * r
        out.append(
            f'<ellipse cx="{num(cx)}" cy="{num(cy + 0.35 * d)}" rx="{num(0.95 * d)}" '
            f'ry="{num(0.8 * d)}" fill="#2a0618" opacity="0.18"/>'
        )
        for fill in ("url(#drop)", "url(#droprim)"):
            out.append(f'<circle cx="{num(cx)}" cy="{num(cy)}" r="{num(d)}" fill="{fill}"/>')
        out.append(
            f'<circle cx="{num(cx - 0.36 * d)}" cy="{num(cy - 0.38 * d)}" r="{num(0.16 * d)}" '
            'fill="#fff" opacity="0.95"/>'
        )
        out.append(
            f'<ellipse cx="{num(cx + 0.28 * d)}" cy="{num(cy + 0.5 * d)}" rx="{num(0.3 * d)}" '
            f'ry="{num(0.12 * d)}" fill="#fff" opacity="0.4"/>'
        )

    for i, (x, y, size) in enumerate(DROPS):
        if i < RUNNING:
            # The path it wiped clear as it ran, and the beads it shed on the way.
            out.append(
                f'<path d="M{num(x * r)} {num((y - 0.5) * r)}V{num(y * r)}" stroke="#fff" '
                f'stroke-opacity="0.12" stroke-width="{num(0.9 * size * r)}" '
                'stroke-linecap="round"/>'
            )
            for k in range(1, 5):
                drop(x + rnd.uniform(-0.01, 0.01), y - 0.1 * k - 0.04, size * (0.38 - 0.06 * k))
        drop(x, y, size)
    for _ in range(30):
        a, rho = rnd.uniform(0, 2 * math.pi), math.sqrt(rnd.uniform(0, 0.85))
        out.append(
            f'<circle cx="{num(rho * math.cos(a) * r)}" cy="{num(rho * math.sin(a) * r)}" '
            f'r="{num(rnd.uniform(0.008, 0.016) * r)}" fill="url(#bead)"/>'
        )
    return "".join(out)


def orb(r):
    """The orb, centred on 0, 0: clouds over a sunset and a sea of cloud, rain on the
    inside of the glass."""
    lens = Lens(r)
    bands = steps(1.35, -0.75, 20)
    sky_d = "".join(
        f'<path fill="{sky(min(1, max(0, (top + 0.45) / 1.7)))}" d="{lens.band(top + 0.02, bottom)}"/>'
        for top, bottom in pairwise(bands)
    )
    sun = lens.see(0.18, -0.22)
    banks = [
        bank(lens, "b1", -0.34, 10, 0.1, 0.19, "#ffe0b5", "#f7a080", "#fff4dd", 1),
        bank(lens, "b2", -0.55, 8, 0.13, 0.22, "#f68e80", "#d24f74", "#ffc9a8", 2),
        bank(lens, "b3", -0.78, 7, 0.15, 0.25, "#b83f6d", "#561541", "#ef8496", 3),
    ]
    wisps = lens.ellipse(0.55, -0.08, 0.3, 0.024) + lens.ellipse(-0.5, -0.04, 0.24, 0.02)
    picture = [
        f'<g filter="url(#blend)">{sky_d}</g>',
        f'<circle cx="{num(sun[0])}" cy="{num(sun[1])}" r="{num(0.7 * r)}" fill="url(#glow)"/>',
        f'<path fill="#fff6dc" d="{lens.circle(0.18, -0.22, 0.13)}"/>',
        f'<path fill="#ffdc9e" opacity="0.8" d="{wisps}"/>',
        cumulus(
            lens,
            [(0.42, 0.8, 0.1), (0.56, 0.86, 0.13), (0.7, 0.8, 0.09)],
            0.72,
            "#e8607e",
            "#ffcaa5",
            "#fff3e2",
        ),
        cumulus(
            lens,
            [(-0.86, 0.02, 0.08), (-0.74, 0.07, 0.1), (-0.62, 0.02, 0.07)],
            -0.04,
            "#e8607e",
            "#ffcaa5",
            "#fff3e2",
        ),
        cumulus(
            lens,
            [
                (-0.6, 0.2, 0.14),
                (-0.44, 0.32, 0.19),
                (-0.2, 0.41, 0.24),
                (0.05, 0.34, 0.2),
                (0.24, 0.23, 0.14),
            ],
            0.08,
            "#d9466f",
            "#ffb487",
            "#fff0d8",
        ),
        f'<g filter="url(#fluff)">{"".join(shapes for _, shapes in banks)}</g>',
    ]
    arc = f"M{num(-0.72 * r)} {num(0.62 * r)}A{num(0.94 * r)} {num(0.94 * r)} 0 0 0 {num(0.72 * r)} {num(0.62 * r)}"
    glass = [
        f'<circle r="{r}" fill="url(#edge)"/>',
        rain(r),
        (
            f'<path d="{arc}" stroke="#ffd2a8" stroke-opacity="0.55" '
            f'stroke-width="{num(0.035 * r)}" fill="none" stroke-linecap="round" filter="url(#soft)"/>'
        ),
        f'<circle r="{r}" fill="url(#rim)"/>',
        (
            f'<ellipse cx="{num(-0.36 * r)}" cy="{num(-0.5 * r)}" rx="{num(0.27 * r)}" '
            f'ry="{num(0.14 * r)}" fill="url(#spec)" '
            f'transform="rotate(-38 {num(-0.36 * r)} {num(-0.5 * r)})"/>'
        ),
        f'<circle cx="{num(-0.47 * r)}" cy="{num(-0.57 * r)}" r="{num(0.05 * r)}" fill="#fff"/>',
        # A fine dark line round the glass keeps the orb's shape on a white page.
        (
            f'<circle r="{num(0.99 * r)}" fill="none" stroke="#3a0a1e" stroke-opacity="0.28" '
            f'stroke-width="{num(0.02 * r)}"/>'
        ),
    ]
    defs = "".join(gradient for gradient, _ in banks) + (
        f'<clipPath id="ball"><circle r="{r}"/></clipPath>'
        f'<filter id="blend" x="-20%" y="-20%" width="140%" height="140%">'
        f'<feGaussianBlur stdDeviation="{num(0.035 * r)}"/></filter>'
        f'<filter id="fluff" x="-10%" y="-10%" width="120%" height="120%">'
        f'<feGaussianBlur stdDeviation="{num(0.012 * r)}"/></filter>'
        f'<filter id="puff" x="-20%" y="-20%" width="140%" height="140%">'
        f'<feGaussianBlur stdDeviation="{num(0.03 * r)}"/></filter>'
        f'<filter id="soft" x="-50%" y="-50%" width="200%" height="200%">'
        f'<feGaussianBlur stdDeviation="{num(0.07 * r)}"/></filter>'
        '<radialGradient id="glow"><stop stop-color="#fff4cf" stop-opacity="0.95"/>'
        '<stop offset="0.35" stop-color="#ffc65c" stop-opacity="0.55"/>'
        '<stop offset="1" stop-color="#ff5e1f" stop-opacity="0"/></radialGradient>'
        '<radialGradient id="edge"><stop offset="0.72" stop-color="#1a0410" stop-opacity="0"/>'
        '<stop offset="1" stop-color="#1a0410" stop-opacity="0.45"/></radialGradient>'
        '<radialGradient id="rim"><stop offset="0.84" stop-color="#fff" stop-opacity="0"/>'
        '<stop offset="0.96" stop-color="#fff" stop-opacity="0.32"/>'
        '<stop offset="1" stop-color="#fff" stop-opacity="0.65"/></radialGradient>'
        '<radialGradient id="spec"><stop stop-color="#fff" stop-opacity="0.9"/>'
        '<stop offset="0.55" stop-color="#fff" stop-opacity="0.3"/>'
        '<stop offset="1" stop-color="#fff" stop-opacity="0"/></radialGradient>'
        # A drop shows the view behind it upside down: the dark sea of cloud on top,
        # the bright sky beneath.
        '<linearGradient id="drop" x1="0" y1="0" x2="0" y2="1">'
        '<stop stop-color="#6c1d4e" stop-opacity="0.7"/>'
        '<stop offset="0.5" stop-color="#ff8a46" stop-opacity="0.55"/>'
        '<stop offset="1" stop-color="#fff3d6" stop-opacity="0.9"/></linearGradient>'
        '<radialGradient id="droprim"><stop offset="0.7" stop-color="#2a0618" stop-opacity="0"/>'
        '<stop offset="1" stop-color="#2a0618" stop-opacity="0.5"/></radialGradient>'
        '<radialGradient id="bead" cx="0.4" cy="0.35"><stop stop-color="#fff" stop-opacity="0.9"/>'
        '<stop offset="0.55" stop-color="#ffd2b0" stop-opacity="0.3"/>'
        '<stop offset="1" stop-color="#5a1338" stop-opacity="0.25"/></radialGradient>'
    )
    return (
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="{-r} {-r} {2 * r} {2 * r}" '
        f'role="img" aria-label="Plovent"><defs>{defs}</defs>'
        f'<g clip-path="url(#ball)">{"".join(picture)}{"".join(glass)}</g></svg>\n'
    )


def main():
    font = load()
    letters, boxes, ball = [], [], None
    shift = 0.0
    for ch, x in layout(font, "Plovent"):
        if ch == "o":
            # The orb: as tall as the o, standing where the o's ink starts.
            _, (x0, y0, x1, y1) = glyph(font, "o", x)
            r = (y1 - y0) / 2
            ball = (x0 + r, (y0 + y1) / 2, r)
            shift = 2 * r - (x1 - x0)
            boxes.append((x0, y0, x0 + 2 * r, y1))
            continue
        d, box = glyph(font, ch, x + shift)
        letters.append(d)
        boxes.append(box)
    x0, y0, x1, y1 = (
        math.floor(min(b[0] for b in boxes)),
        math.floor(min(b[1] for b in boxes)),
        math.ceil(max(b[2] for b in boxes)),
        math.ceil(max(b[3] for b in boxes)),
    )
    em = font.face.upem
    cx, cy, r = ball
    # Laid out as oxfmt lays it out, so `pnpm check` passes it as written.
    (SITE / "src/components/wordmark.gen.ts").write_text(
        "// Written by scripts/wordmark.py: re-run it rather than editing this file.\n"
        "\n"
        f"/** The ink's box in Inter Tight's units, {em} to the em, the baseline at 0. */\n"
        f'export const VIEWBOX = "{x0} {y0} {x1 - x0} {y1 - y0}";\n'
        "\n"
        "/** The box in ems of the type it stands for. */\n"
        f'export const WIDTH = "{(x1 - x0) / em:.4f}em";\n'
        f'export const HEIGHT = "{(y1 - y0) / em:.4f}em";\n'
        "\n"
        "/** P, l, v, e, n and t. */\n"
        f'export const LETTERS =\n\t"{"".join(letters)}";\n'
        "\n"
        "/** Where the orb, public/mark.svg, stands in for the o. */\n"
        f"export const ORB = {{ cx: {num(cx)}, cy: {num(cy)}, r: {num(r)} }};\n"
    )
    (SITE / "public/mark.svg").write_text(orb(MARK_R))


if __name__ == "__main__":
    main()
