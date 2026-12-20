#!/usr/bin/env python3
"""Convert assets/icon-source.jpg into transparent rounded-square PNG and multi-size ICO."""

from pathlib import Path
import math
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parent.parent
SRC = ROOT / "assets" / "icon-source.jpg"
OUT_MASTER = ROOT / "assets" / "icon-master.png"
OUT_ICO = ROOT / "assets" / "icon.ico"
OUT_PUBLIC_PNG = ROOT / "public" / "icon.png"
OUT_PUBLIC_ICO = ROOT / "public" / "favicon.ico"


def color_dist(a, b):
    return math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2)


def detect_tile_bbox(img: Image.Image, threshold: float = 20.0):
    rgb = img.convert("RGB")
    w, h = rgb.size
    px = rgb.load()

    # Sample the outer corners to estimate background color
    samples = [
        px[2, 2],
        px[w - 3, 2],
        px[2, h - 3],
        px[w - 3, h - 3],
        px[w // 2, 2],
        px[w // 2, h - 3],
        px[2, h // 2],
        px[w - 3, h // 2],
    ]
    bg = tuple(round(sum(s[i] for s in samples) / len(samples)) for i in range(3))

    min_x, min_y = w, h
    max_x, max_y = 0, 0
    found = False
    for y in range(h):
        for x in range(w):
            if color_dist(px[x, y], bg) > threshold:
                if x < min_x:
                    min_x = x
                if y < min_y:
                    min_y = y
                if x > max_x:
                    max_x = x
                if y > max_y:
                    max_y = y
                found = True

    if not found:
        return (0, 0, w, h)

    # Make it a centered square with a slight inset to avoid soft shadow fringe
    cx = (min_x + max_x) / 2.0
    cy = (min_y + max_y) / 2.0
    side = max(max_x - min_x + 1, max_y - min_y + 1)
    # Trim 1px edge halo if present
    side = max(16, int(round(side - 2)))
    left = max(0, int(round(cx - side / 2.0)))
    top = max(0, int(round(cy - side / 2.0)))
    right = min(w, left + side)
    bottom = min(h, top + side)
    return (left, top, right, bottom)


def rounded_rect_mask(size: int, radius: int, supersample: int = 4) -> Image.Image:
    hi = size * supersample
    mask = Image.new("L", (hi, hi), 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle((0, 0, hi - 1, hi - 1), radius=radius * supersample, fill=255)
    return mask.resize((size, size), Image.LANCZOS)


def main():
    if not SRC.exists():
        raise FileNotFoundError(f"Missing icon source: {SRC}")

    img = Image.open(SRC).convert("RGBA")
    bbox = detect_tile_bbox(img, threshold=18.0)
    cropped = img.crop(bbox)
    master_size = 512
    master = cropped.resize((master_size, master_size), Image.LANCZOS)

    # Match the rounded-square tile corners (~22% corner radius)
    radius = int(round(master_size * 0.225))
    mask = rounded_rect_mask(master_size, radius=radius, supersample=4)
    master.putalpha(mask)

    OUT_MASTER.parent.mkdir(parents=True, exist_ok=True)
    OUT_PUBLIC_PNG.parent.mkdir(parents=True, exist_ok=True)

    master.save(OUT_MASTER, format="PNG")

    pub_png = master.resize((128, 128), Image.LANCZOS)
    pub_png.save(OUT_PUBLIC_PNG, format="PNG")

    ico_sizes = [(16, 16), (24, 24), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]
    master.save(OUT_ICO, format="ICO", sizes=ico_sizes)
    OUT_PUBLIC_ICO.write_bytes(OUT_ICO.read_bytes())

    print(f"bbox={bbox}, master={OUT_MASTER} ({OUT_MASTER.stat().st_size} B)")
    print(f"ico={OUT_ICO} ({OUT_ICO.stat().st_size} B)")
    print(f"public png={OUT_PUBLIC_PNG} ({OUT_PUBLIC_PNG.stat().st_size} B)")


if __name__ == "__main__":
    main()
