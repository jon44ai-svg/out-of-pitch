#!/usr/bin/env python3
"""Regenerate the PWA PNG icons from the same artwork as public/icon.svg.

Why PNGs at all (bug #2): Chrome installs with an SVG icon declared
sizes:"any", but Firefox for Android only offers "Install" (vs a plain
home-screen shortcut) when the manifest has an icon with a declared size
whose shorter side is >= 192px. So we ship real 192/512 PNGs (purpose
"any") plus a full-bleed 512 maskable icon (artwork inside the 80% safe
zone) alongside the SVG.

Run: python3 scripts/generate-icons.py   (needs Pillow)
"""
from pathlib import Path
from PIL import Image, ImageDraw

PUBLIC = Path(__file__).resolve().parent.parent / "public"
BG = (20, 16, 31)        # #14101f
ACCENT = (177, 140, 255)  # #b18cff
DOT = (255, 209, 102)     # #ffd166
SS = 4  # supersample factor for antialiasing


def draw(size: int, maskable: bool) -> Image.Image:
    s = size * SS
    img = Image.new("RGB", (s, s), BG)
    d = ImageDraw.Draw(img)
    if not maskable:
        # Rounded-corner tile like icon.svg (transparent corners).
        img = Image.new("RGBA", (s, s), (0, 0, 0, 0))
        d = ImageDraw.Draw(img)
        d.rounded_rectangle([0, 0, s - 1, s - 1], radius=int(96 / 512 * s), fill=BG + (255,))
    # Artwork coordinates are in the SVG's 512x512 viewBox. For maskable,
    # shrink into the central 80% safe zone; the background stays full-bleed.
    scale = s / 512 * (0.8 if maskable else 1.0)
    off = (s - 512 * scale) / 2
    pts = [(96, 256), (144, 256), (168, 160), (216, 352), (256, 224), (280, 256), (416, 256)]
    xy = [(off + x * scale, off + y * scale) for x, y in pts]
    d.line(xy, fill=ACCENT, width=max(1, round(28 * scale)), joint="curve")
    for x, y in (xy[0], xy[-1]):  # round line caps
        r = 14 * scale
        d.ellipse([x - r, y - r, x + r, y + r], fill=ACCENT)
    cx, cy, r = off + 384 * scale, off + 128 * scale, 28 * scale
    d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=DOT)
    return img.resize((size, size), Image.LANCZOS)


for name, size, maskable in [
    ("icon-192.png", 192, False),
    ("icon-512.png", 512, False),
    ("icon-maskable-512.png", 512, True),
    ("apple-touch-icon.png", 180, True),
]:
    draw(size, maskable).save(PUBLIC / name)
    print("wrote", PUBLIC / name)
