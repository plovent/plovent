# /// script
# requires-python = ">=3.12"
# dependencies = ["brotli==1.2.0", "fonttools==4.66.0", "uharfbuzz==0.56.2"]
#
# [tool.uv]
# exclude-newer = "7 days"
# ///
"""
Draws the wordmark: "Plovent" in Inter Tight 500, its o a glass orb.

    uv run apps/site/scripts/wordmark.py

Writes `src/components/wordmark.gen.ts`, the letters and the orb's place that
`logo.tsx` draws. Re-run it when the type changes; it reads Inter Tight from the
site's own `@fontsource-variable` package, so run `pnpm install` first.

The orb is the o's height and stands on the baseline with the o's overshoot;
the letters after it move along by the width it adds. The orb itself is the mark
(`src/lib/mark.ts`), drawn by orb3d: `pnpm mark` renders its picture,
`public/mark.png`, and the live mark paints over that. The picture is 96px: three
times the o at its largest, and a multiple of 48, as Google Search asks of a favicon.
"""

import io
import math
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

    def share(length, whole):
        """A percentage of the box, as oxfmt writes the number: no trailing zeros."""
        return f"{100 * length / whole:.4f}".rstrip("0").rstrip(".")

    # The orb's square from the same rounded numbers the SVG draws it with.
    left, top, size = round(cx) - round(r), round(cy) - round(r), 2 * round(r)
    box = (
        f"left: {share(left - x0, x1 - x0)}, top: {share(top - y0, y1 - y0)}, "
        f"width: {share(size, x1 - x0)}, height: {share(size, y1 - y0)}"
    )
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
        "/** Where the orb, public/mark.png, stands in for the o. */\n"
        f"export const ORB = {{ cx: {num(cx)}, cy: {num(cy)}, r: {num(r)} }};\n"
        "\n"
        "/** The same square in percent of the box, where the live orb lies over the letters. */\n"
        f"export const ORB_BOX = {{ {box} }};\n"
    )


if __name__ == "__main__":
    main()
