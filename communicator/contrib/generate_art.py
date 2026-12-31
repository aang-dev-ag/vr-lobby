#!/usr/bin/env python3
"""Generate Frame Communicator icon and Steam Frame library artwork into communicator/contrib/art/.

Run locally with:
    uv run --with pillow python3 communicator/contrib/generate_art.py
"""

from __future__ import annotations

import math
from pathlib import Path

from PIL import Image, ImageChops, ImageDraw, ImageFilter, ImageFont

OUT_DIR = Path(__file__).resolve().parent / "art"
SS = 2  # 2x supersampling for crisp anti-aliased edges

# Palette matching communicator/crates/render/src/theme.rs and dashboard/src/thumbnail.rs.
BG = (13, 17, 23)            # #0d1117
BG_DEEP = (8, 11, 16)        # darker edge vignette
CARD = (22, 27, 34)          # #161b22
CONTROL = (33, 38, 45)       # #21262d
BORDER = (110, 118, 129)     # #6e7681
TEXT = (230, 237, 243)       # #e6edf3
TEXT_MUTED = (145, 152, 161) # #9198a1
ACCENT = (226, 125, 253)     # #e27dfd
ACCENT_SOFT = (240, 196, 250)# #f0c4fa
GPU_BLUE = (88, 166, 255)    # #58a6ff
SUCCESS = (63, 185, 80)      # #3fb950

BOLD_FONTS = [
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/System/Library/Fonts/HelveticaNeue.ttc",
    "/System/Library/Fonts/Helvetica.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
]
REGULAR_FONTS = [
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/System/Library/Fonts/HelveticaNeue.ttc",
    "/System/Library/Fonts/Helvetica.ttc",
    "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
]


def load_font(
    candidates: list[str],
    size: int,
    index: int = 0,
) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for path in candidates:
        p = Path(path)
        if not p.exists():
            continue
        try:
            if p.suffix.lower() == ".ttc":
                try:
                    return ImageFont.truetype(str(p), size, index=index)
                except OSError:
                    return ImageFont.truetype(str(p), size, index=0)
            return ImageFont.truetype(str(p), size)
        except OSError:
            continue
    return ImageFont.load_default()


def vertical_gradient(
    w: int,
    h: int,
    c0: tuple[int, int, int],
    c1: tuple[int, int, int],
    c_mid: tuple[int, int, int] | None = None,
) -> Image.Image:
    strip = Image.new("RGB", (1, h))
    for y in range(h):
        t = y / max(1, h - 1)
        if c_mid is not None:
            if t < 0.5:
                u = t * 2.0
                col = tuple(int(c0[i] + (c_mid[i] - c0[i]) * u) for i in range(3))
            else:
                u = (t - 0.5) * 2.0
                col = tuple(int(c_mid[i] + (c1[i] - c_mid[i]) * u) for i in range(3))
        else:
            col = tuple(int(c0[i] + (c1[i] - c0[i]) * t) for i in range(3))
        strip.putpixel((0, y), col)
    return strip.resize((w, h), Image.Resampling.BILINEAR)


def diagonal_gradient(
    w: int,
    h: int,
    c0: tuple[int, int, int],
    c1: tuple[int, int, int],
) -> Image.Image:
    # Fast bilinear diagonal interpolation via a tiny 2x2 texture.
    corner = Image.new("RGB", (2, 2))
    mid = tuple((c0[i] + c1[i]) // 2 for i in range(3))
    corner.putpixel((0, 0), c0)
    corner.putpixel((1, 0), mid)
    corner.putpixel((0, 1), mid)
    corner.putpixel((1, 1), c1)
    return corner.resize((w, h), Image.Resampling.BILINEAR)


def add_radial_glow(
    canvas: Image.Image,
    cx: float,
    cy: float,
    radius: float,
    color: tuple[int, int, int],
    max_alpha: int,
) -> None:
    w, h = canvas.size
    glow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(glow)
    steps = 36
    for i in range(steps, 0, -1):
        frac = i / steps
        r = radius * frac
        a = int(max_alpha * ((1.0 - frac) ** 1.8) * 0.24 + (max_alpha / steps) * (1.0 - frac * 0.65))
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(*color, min(255, max(0, a))))
    glow = glow.filter(ImageFilter.GaussianBlur(radius=max(2.0, radius * 0.08)))
    canvas.alpha_composite(glow)


def add_telemetry_waves(
    canvas: Image.Image,
    y_base: float,
    amp: float,
    line_width: int,
    alpha_scale: float = 1.0,
    x_start: float = 0.0,
    x_end: float | None = None,
) -> None:
    """Draw subtle dual-series telemetry curves (magenta FPS/voice + blue GPU) and gridlines."""
    w, h = canvas.size
    if x_end is None:
        x_end = float(w)
    span = max(1.0, x_end - x_start)

    layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)

    # Subtle horizontal grid rules.
    for offset in (-1.2, -0.4, 0.4, 1.2):
        gy = y_base + amp * offset
        d.line(
            [(x_start, gy), (x_end, gy)],
            fill=(*BORDER, int(36 * alpha_scale)),
            width=max(1, line_width // 2),
        )

    steps = 120
    blue_pts: list[tuple[float, float]] = []
    mag_pts: list[tuple[float, float]] = []
    for i in range(steps + 1):
        t = i / steps
        x = x_start + span * t
        env = math.sin(t * math.pi) ** 0.45
        by = y_base + amp * (0.28 + 0.55 * math.sin(t * math.tau * 1.4 + 0.6) * env + 0.16 * math.cos(t * math.tau * 3.1))
        my = y_base - amp * (0.15 + 0.62 * math.sin(t * math.tau * 1.9 - 0.4) * env + 0.22 * math.sin(t * math.tau * 4.2 + 0.9))
        blue_pts.append((x, by))
        mag_pts.append((x, my))

    # Translucent GPU area fill under the blue curve, extending down softly with a vertical fade.
    fill_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    fd = ImageDraw.Draw(fill_layer)
    fill_bottom = y_base + amp * 2.2
    fill_poly = [*blue_pts, (x_end, fill_bottom), (x_start, fill_bottom)]
    fd.polygon(fill_poly, fill=(*GPU_BLUE, int(26 * alpha_scale)))
    fade = Image.new("L", (1, h), 255)
    fade_start = max(0, int(y_base))
    fade_end = min(h - 1, int(fill_bottom))
    for y in range(fade_start, h):
        t = min(1.0, (y - fade_start) / max(1, fade_end - fade_start))
        fade.putpixel((0, y), int(255 * ((1.0 - t) ** 1.6)))
    fade_mask = fade.resize((w, h), Image.Resampling.BILINEAR)
    fill_layer.putalpha(ImageChops.multiply(fill_layer.getchannel("A"), fade_mask))
    canvas.alpha_composite(fill_layer)

    # Crisp strokes with soft glow.
    d.line(blue_pts, fill=(*GPU_BLUE, int(135 * alpha_scale)), width=line_width, joint="curve")
    d.line(mag_pts, fill=(*ACCENT, int(155 * alpha_scale)), width=line_width, joint="curve")

    halo = layer.filter(ImageFilter.GaussianBlur(radius=max(2.0, line_width * 1.8)))
    canvas.alpha_composite(halo)
    canvas.alpha_composite(layer)


def draw_speech_bubble_emblem(
    canvas: Image.Image,
    cx: float,
    cy: float,
    size: float,
    show_status_dot: bool = False,
) -> None:
    """Draw the speech bubble with 5 rounded voice equalizer bars (matching dashboard thumbnail.rs)."""
    w, h = canvas.size
    scale = size / 256.0

    def pt(px: float, py: float) -> tuple[float, float]:
        return (cx + (px - 128.0) * scale, cy + (py - 118.0) * scale)

    def rect(x: float, y: float, rw: float, rh: float) -> list[float]:
        x0, y0 = pt(x, y)
        return [x0, y0, x0 + rw * scale, y0 + rh * scale]

    glow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    gd.rounded_rectangle(rect(28, 34, 200, 134), radius=38 * scale, fill=(*ACCENT, 85))
    tail_glow = [pt(68, 160), pt(54, 206), pt(110, 160)]
    gd.polygon(tail_glow, fill=(*ACCENT, 70))
    glow = glow.filter(ImageFilter.GaussianBlur(radius=max(3.0, size * 0.06)))
    canvas.alpha_composite(glow)

    emblem = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    ed = ImageDraw.Draw(emblem)

    # Bubble + tail drawn as exact outer ACCENT silhouette with uniform inward-offset CARD interior (zero seams).
    sw = 8.0
    p_tl = (68.0, 156.0)
    p_tip = (64.0, 198.0)
    p_tr = (120.0, 156.0)

    def offset_line(a: tuple[float, float], b: tuple[float, float], dist: float) -> tuple[tuple[float, float], tuple[float, float]]:
        dx, dy = b[0] - a[0], b[1] - a[1]
        length = math.hypot(dx, dy)
        nx, ny = -dy / length, dx / length
        return ((a[0] + nx * dist, a[1] + ny * dist), (b[0] + nx * dist, b[1] + ny * dist))

    def intersect(
        l1: tuple[tuple[float, float], tuple[float, float]],
        l2: tuple[tuple[float, float], tuple[float, float]],
    ) -> tuple[float, float]:
        (x1, y1), (x2, y2) = l1
        (x3, y3), (x4, y4) = l2
        denom = (x1 - x2) * (y3 - y4) - (y1 - y2) * (x3 - x4)
        t = ((x1 - x3) * (y3 - y4) - (y1 - y3) * (x3 - x4)) / denom
        return (x1 + t * (x2 - x1), y1 + t * (y2 - y1))

    # Left leg normal points down-right when reversed (tip->tl); compute inward offset explicitly toward interior.
    l_in = offset_line(p_tip, p_tl, sw)
    r_in = offset_line(p_tr, p_tip, sw)
    tip_in = intersect(l_in, r_in)
    y_cut = 152.0
    top_cut = ((0.0, y_cut), (256.0, y_cut))
    l_top_in = intersect(l_in, top_cut)
    r_top_in = intersect(r_in, top_cut)

    bubble_rect = rect(30, 36, 196, 130)
    inner_rect = rect(30 + sw, 36 + sw, 196 - 2 * sw, 130 - 2 * sw)

    # Outer silhouette (tail + rounded bubble).
    ed.polygon([pt(*p_tl), pt(*p_tip), pt(*p_tr)], fill=(*ACCENT, 255))
    ed.rounded_rectangle(bubble_rect, radius=38 * scale, fill=(*ACCENT, 255))

    # Inner cavity cleanly cuts across the bottom stroke seam.
    ed.rounded_rectangle(inner_rect, radius=(38 - sw) * scale, fill=(*CARD, 255))
    ed.polygon([pt(*l_top_in), pt(*tip_in), pt(*r_top_in)], fill=(*CARD, 255))

    # Subtle inner highlight ring inside the bubble cavity only (above the tail opening).
    ed.rounded_rectangle(
        rect(44, 50, 168, 102),
        radius=24 * scale,
        outline=(*ACCENT_SOFT, 34),
        width=max(1, int(round(2.0 * scale))),
    )

    # Five rounded voice equalizer bars (heights matching thumbnail.rs proportions).
    bar_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    bd = ImageDraw.Draw(bar_layer)
    for i, bh in enumerate((32.0, 66.0, 96.0, 56.0, 28.0)):
        bx = 64.0 + 28.0 * i
        by = 101.0 - bh / 2.0
        col = ACCENT_SOFT if i == 2 else ACCENT
        bd.rounded_rectangle(rect(bx, by, 15.0, bh), radius=7.5 * scale, fill=(*col, 255))
    bar_halo = bar_layer.filter(ImageFilter.GaussianBlur(radius=max(1.5, 4.0 * scale)))
    emblem.alpha_composite(bar_halo)
    emblem.alpha_composite(bar_layer)

    if show_status_dot:
        dot_cx, dot_cy = pt(214, 48)
        dot_r = 16.0 * scale
        ed.ellipse(
            [dot_cx - dot_r - 4 * scale, dot_cy - dot_r - 4 * scale, dot_cx + dot_r + 4 * scale, dot_cy + dot_r + 4 * scale],
            fill=(*BG, 255),
        )
        ed.ellipse([dot_cx - dot_r, dot_cy - dot_r, dot_cx + dot_r, dot_cy + dot_r], fill=(*SUCCESS, 255))

    canvas.alpha_composite(emblem)


def measure_tracked(
    draw: ImageDraw.ImageDraw,
    text: str,
    font: ImageFont.FreeTypeFont | ImageFont.ImageFont,
    tracking: float,
) -> tuple[list[float], float]:
    widths: list[float] = []
    for ch in text:
        bb = draw.textbbox((0, 0), ch, font=font)
        adv = draw.textlength(ch, font=font) if hasattr(draw, "textlength") else float(bb[2] - bb[0])
        widths.append(float(adv))
    total = sum(widths) + tracking * max(0, len(text) - 1)
    return widths, total


def draw_text_with_shadow(
    canvas: Image.Image,
    xy: tuple[float, float],
    text: str,
    font: ImageFont.FreeTypeFont | ImageFont.ImageFont,
    fill: tuple[int, int, int, int],
    anchor: str = "mm",
    shadow_offset: tuple[float, float] = (0, 6),
    shadow_blur: float = 10.0,
    shadow_alpha: int = 185,
    tracking: float = 0.0,
) -> float:
    w, h = canvas.size
    shadow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    fg = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    fd = ImageDraw.Draw(fg)

    if tracking <= 0.0:
        bb = fd.textbbox((0, 0), text, font=font)
        tw = float(bb[2] - bb[0])
        sd.text(
            (xy[0] + shadow_offset[0], xy[1] + shadow_offset[1]),
            text,
            font=font,
            fill=(0, 0, 0, shadow_alpha),
            anchor=anchor,
        )
        fd.text(xy, text, font=font, fill=fill, anchor=anchor)
    else:
        widths, tw = measure_tracked(fd, text, font, tracking)
        if anchor.startswith("m"):
            x = xy[0] - tw / 2.0
        elif anchor.startswith("r"):
            x = xy[0] - tw
        else:
            x = xy[0]
        v_anchor = "l" + anchor[1]
        for ch, cw in zip(text, widths):
            sd.text(
                (x + shadow_offset[0], xy[1] + shadow_offset[1]),
                ch,
                font=font,
                fill=(0, 0, 0, shadow_alpha),
                anchor=v_anchor,
            )
            fd.text((x, xy[1]), ch, font=font, fill=fill, anchor=v_anchor)
            x += cw + tracking

    shadow = shadow.filter(ImageFilter.GaussianBlur(radius=shadow_blur))
    canvas.alpha_composite(shadow)
    canvas.alpha_composite(fg)
    return tw


def fit_font(
    candidates: list[str],
    text: str,
    max_width: float,
    start_size: int,
    tracking_ratio: float = 0.04,
) -> tuple[ImageFont.FreeTypeFont | ImageFont.ImageFont, float]:
    probe = ImageDraw.Draw(Image.new("RGBA", (16, 16)))
    size = start_size
    while size > 18:
        font = load_font(candidates, size, index=1)
        tracking = size * tracking_ratio
        _, tw = measure_tracked(probe, text, font, tracking)
        if tw <= max_width:
            return font, tracking
        size -= 2
    return load_font(candidates, 18, index=1), 0.0


def make_icon() -> None:
    size = 256 * SS
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))

    bg = diagonal_gradient(size, size, (24, 28, 42), BG_DEEP).convert("RGBA")
    add_radial_glow(bg, size * 0.5, size * 0.36, size * 0.56, ACCENT, 125)
    add_radial_glow(bg, size * 0.78, size * 0.80, size * 0.42, GPU_BLUE, 75)

    mask = Image.new("L", (size, size), 0)
    md = ImageDraw.Draw(mask)
    margin = int(size * 0.04)
    radius = int(size * 0.22)
    md.rounded_rectangle([margin, margin, size - margin, size - margin], radius=radius, fill=255)
    canvas.paste(bg, (0, 0), mask)

    bd = ImageDraw.Draw(canvas)
    bd.rounded_rectangle(
        [margin, margin, size - margin, size - margin],
        radius=radius,
        outline=(*ACCENT, 155),
        width=max(3, int(size * 0.022)),
    )

    draw_speech_bubble_emblem(canvas, size * 0.50, size * 0.48, size * 0.80, show_status_dot=True)
    out = canvas.resize((256, 256), Image.Resampling.LANCZOS)
    out.save(OUT_DIR / "icon.png", "PNG")


def make_grid() -> None:
    w, h = 600 * SS, 900 * SS
    canvas = vertical_gradient(w, h, BG_DEEP, (11, 15, 22), c_mid=BG).convert("RGBA")
    add_radial_glow(canvas, w * 0.50, h * 0.36, w * 0.64, ACCENT, 130)
    add_radial_glow(canvas, w * 0.78, h * 0.66, w * 0.54, GPU_BLUE, 85)
    add_telemetry_waves(canvas, y_base=h * 0.56, amp=h * 0.055, line_width=3 * SS, alpha_scale=0.65)

    # Subtle outer frame border matching the overlay card aesthetic.
    d = ImageDraw.Draw(canvas)
    d.rectangle([18 * SS, 18 * SS, w - 18 * SS, h - 18 * SS], outline=(*ACCENT, 58), width=2 * SS)

    draw_speech_bubble_emblem(canvas, w * 0.50, h * 0.35, w * 0.68, show_status_dot=True)

    line1 = "FRAME"
    line2 = "COMMUNICATOR"
    f1, t1 = fit_font(BOLD_FONTS, line1, w * 0.80, 74 * SS, tracking_ratio=0.07)
    f2, t2 = fit_font(BOLD_FONTS, line2, w * 0.82, 52 * SS, tracking_ratio=0.045)

    draw_text_with_shadow(
        canvas,
        (w * 0.50, h * 0.675),
        line1,
        f1,
        (*TEXT, 255),
        anchor="mm",
        shadow_offset=(0, 5 * SS),
        shadow_blur=8 * SS,
        tracking=t1,
    )
    tw2 = draw_text_with_shadow(
        canvas,
        (w * 0.50, h * 0.742),
        line2,
        f2,
        (*ACCENT_SOFT, 255),
        anchor="mm",
        shadow_offset=(0, 5 * SS),
        shadow_blur=8 * SS,
        tracking=t2,
    )

    bar_w = min(w * 0.60, tw2 * 0.76)
    bar_y = h * 0.798
    d2 = ImageDraw.Draw(canvas)
    d2.rounded_rectangle(
        [w * 0.50 - bar_w / 2, bar_y - 2 * SS, w * 0.50 + bar_w / 2, bar_y + 2 * SS],
        radius=2 * SS,
        fill=(*ACCENT, 235),
    )

    sub_font, sub_track = fit_font(REGULAR_FONTS, "VR VOICE & PERF OVERLAY", w * 0.82, 23 * SS, tracking_ratio=0.14)
    draw_text_with_shadow(
        canvas,
        (w * 0.50, h * 0.848),
        "VR VOICE & PERF OVERLAY",
        sub_font,
        (*TEXT_MUTED, 240),
        anchor="mm",
        shadow_offset=(0, 2 * SS),
        shadow_blur=4 * SS,
        shadow_alpha=140,
        tracking=sub_track,
    )

    out = canvas.convert("RGB").resize((600, 900), Image.Resampling.LANCZOS)
    out.save(OUT_DIR / "grid.png", "PNG")


def make_wide() -> None:
    w, h = 920 * SS, 430 * SS
    canvas = vertical_gradient(w, h, BG_DEEP, (11, 15, 22), c_mid=BG).convert("RGBA")
    add_radial_glow(canvas, w * 0.22, h * 0.50, h * 0.82, ACCENT, 130)
    add_radial_glow(canvas, w * 0.76, h * 0.60, h * 0.72, GPU_BLUE, 82)
    add_telemetry_waves(canvas, y_base=h * 0.77, amp=h * 0.08, line_width=3 * SS, alpha_scale=0.55)

    d = ImageDraw.Draw(canvas)
    d.rectangle([14 * SS, 14 * SS, w - 14 * SS, h - 14 * SS], outline=(*ACCENT, 52), width=2 * SS)

    draw_speech_bubble_emblem(canvas, w * 0.215, h * 0.50, h * 0.74, show_status_dot=True)

    tx = w * 0.395
    avail = w * 0.525
    f1, t1 = fit_font(BOLD_FONTS, "FRAME", avail, 62 * SS, tracking_ratio=0.06)
    f2, t2 = fit_font(BOLD_FONTS, "COMMUNICATOR", avail, 52 * SS, tracking_ratio=0.04)

    draw_text_with_shadow(
        canvas,
        (tx, h * 0.37),
        "FRAME",
        f1,
        (*TEXT, 255),
        anchor="lm",
        shadow_offset=(0, 5 * SS),
        shadow_blur=8 * SS,
        tracking=t1,
    )
    tw2 = draw_text_with_shadow(
        canvas,
        (tx, h * 0.505),
        "COMMUNICATOR",
        f2,
        (*ACCENT_SOFT, 255),
        anchor="lm",
        shadow_offset=(0, 5 * SS),
        shadow_blur=8 * SS,
        tracking=t2,
    )

    bar_w = min(avail * 0.85, tw2 * 0.82)
    bar_y = h * 0.605
    d2 = ImageDraw.Draw(canvas)
    d2.rounded_rectangle([tx, bar_y - 2 * SS, tx + bar_w, bar_y + 2 * SS], radius=2 * SS, fill=(*ACCENT, 235))

    sub_font, sub_track = fit_font(REGULAR_FONTS, "VR VOICE & PERF OVERLAY", avail, 24 * SS, tracking_ratio=0.10)
    draw_text_with_shadow(
        canvas,
        (tx, h * 0.685),
        "VR VOICE & PERF OVERLAY",
        sub_font,
        (*TEXT_MUTED, 240),
        anchor="lm",
        shadow_offset=(0, 2 * SS),
        shadow_blur=4 * SS,
        shadow_alpha=140,
        tracking=sub_track,
    )

    out = canvas.convert("RGB").resize((920, 430), Image.Resampling.LANCZOS)
    out.save(OUT_DIR / "wide.png", "PNG")


def make_hero() -> None:
    """Atmospheric hero banner with NO title text (Steam overlays logo.png)."""
    w, h = 1920 * SS, 620 * SS
    canvas = vertical_gradient(w, h, BG_DEEP, (12, 16, 24), c_mid=BG).convert("RGBA")

    add_radial_glow(canvas, w * 0.18, h * 0.48, h * 0.85, ACCENT, 115)
    add_radial_glow(canvas, w * 0.82, h * 0.46, h * 0.85, GPU_BLUE, 105)
    add_radial_glow(canvas, w * 0.50, h * 0.86, w * 0.30, ACCENT, 70)

    # Subtle dark panel grid across the backdrop, keeping the center clean for logo.png.
    grid = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    gd = ImageDraw.Draw(grid)
    step = int(h * 0.16)
    for x in range(step, w, step):
        gd.line([(x, 0), (x, h)], fill=(*CONTROL, 90), width=max(1, SS))
    for y in range(step, h, step):
        gd.line([(0, y), (w, y)], fill=(*CONTROL, 90), width=max(1, SS))
    canvas.alpha_composite(grid)

    # Dual telemetry waves running edge-to-edge along the lower half.
    add_telemetry_waves(canvas, y_base=h * 0.62, amp=h * 0.12, line_width=4 * SS, alpha_scale=0.85)

    # Faint flanking overlay cards hinting at the voice + performance HUD.
    cards = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    cd = ImageDraw.Draw(cards)
    for x0, x1, accent in ((w * 0.04, w * 0.21, ACCENT), (w * 0.79, w * 0.96, GPU_BLUE)):
        y0, y1 = h * 0.20, h * 0.76
        cd.rounded_rectangle([x0, y0, x1, y1], radius=22 * SS, fill=(*CARD, 120), outline=(*accent, 110), width=3 * SS)
        bar_x = x0 + (x1 - x0) * 0.12
        for frac, width_frac, col in (
            (0.24, 0.42, accent),
            (0.42, 0.70, TEXT_MUTED),
            (0.56, 0.56, TEXT_MUTED),
            (0.72, 0.64, SUCCESS if accent == ACCENT else GPU_BLUE),
        ):
            by = y0 + (y1 - y0) * frac
            cd.rounded_rectangle(
                [bar_x, by, bar_x + (x1 - x0) * width_frac, by + 10 * SS],
                radius=5 * SS,
                fill=(*col, 95),
            )
    cards = cards.filter(ImageFilter.GaussianBlur(radius=1.2 * SS))
    canvas.alpha_composite(cards)

    # Soft bottom vignette for Steam UI buttons.
    vig = Image.new("RGBA", (1, h), (0, 0, 0, 0))
    for y in range(h):
        t = y / max(1, h - 1)
        a = int(150 * ((t - 0.52) / 0.48) ** 1.5) if t > 0.52 else 0
        vig.putpixel((0, y), (*BG_DEEP, a))
    canvas.alpha_composite(vig.resize((w, h), Image.Resampling.BILINEAR))

    out = canvas.convert("RGB").resize((1920, 620), Image.Resampling.LANCZOS)
    out.save(OUT_DIR / "hero.png", "PNG")


def make_logo() -> None:
    """Transparent RGBA logo overlaid on hero.png in Steam details view."""
    w, h = 1280 * SS, 480 * SS
    canvas = Image.new("RGBA", (w, h), (0, 0, 0, 0))

    emblem_size = h * 0.62
    line1 = "FRAME"
    line2 = "COMMUNICATOR"
    f1, t1 = fit_font(BOLD_FONTS, line1, w * 0.62, 108 * SS, tracking_ratio=0.07)
    f2, t2 = fit_font(BOLD_FONTS, line2, w * 0.68, 86 * SS, tracking_ratio=0.05)

    probe = ImageDraw.Draw(canvas)
    _, tw1 = measure_tracked(probe, line1, f1, t1)
    _, tw2 = measure_tracked(probe, line2, f2, t2)
    text_w = max(tw1, tw2)

    gap = 46 * SS
    emblem_w = emblem_size * 0.88
    group_w = emblem_w + gap + text_w
    start_x = (w - group_w) / 2.0
    cy = h * 0.50

    draw_speech_bubble_emblem(canvas, start_x + emblem_w / 2.0, cy, emblem_size, show_status_dot=True)

    tx = start_x + emblem_w + gap
    draw_text_with_shadow(
        canvas,
        (tx, cy - h * 0.105),
        line1,
        f1,
        (*TEXT, 255),
        anchor="lm",
        shadow_offset=(0, 8 * SS),
        shadow_blur=14 * SS,
        shadow_alpha=215,
        tracking=t1,
    )
    draw_text_with_shadow(
        canvas,
        (tx, cy + h * 0.105),
        line2,
        f2,
        (*ACCENT_SOFT, 255),
        anchor="lm",
        shadow_offset=(0, 8 * SS),
        shadow_blur=14 * SS,
        shadow_alpha=215,
        tracking=t2,
    )

    out = canvas.resize((1280, 480), Image.Resampling.LANCZOS)
    out.save(OUT_DIR / "logo.png", "PNG")


def main() -> None:
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    make_icon()
    make_grid()
    make_wide()
    make_hero()
    make_logo()
    for name in ("icon.png", "grid.png", "wide.png", "hero.png", "logo.png"):
        p = OUT_DIR / name
        im = Image.open(p)
        print(f"{name}: {im.size[0]}x{im.size[1]} {im.mode} ({p.stat().st_size} bytes)")


if __name__ == "__main__":
    main()
