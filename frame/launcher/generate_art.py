#!/usr/bin/env python3
"""Generate VR Lobby icon and Steam Frame library artwork into frame/launcher/art/.

Run locally with:
    uv run --with pillow python3 frame/launcher/generate_art.py
"""

from __future__ import annotations

import math
import random
from pathlib import Path

from PIL import Image, ImageDraw, ImageFilter, ImageFont

OUT_DIR = Path(__file__).resolve().parent / "art"
SS = 2  # 2x supersampling for crisp anti-aliased edges

# Palette matching web/index.html (#0ea5e9) and cosmic void lobby backdrop.
NAVY_TOP = (8, 16, 32)       # #081020
NAVY_MID = (12, 27, 52)      # #0c1b34
NAVY_BOT = (15, 35, 66)      # #0f2342
CYAN = (14, 165, 233)        # #0ea5e9
CYAN_BRIGHT = (56, 189, 248) # #38bdf8
ICE = (224, 242, 254)        # #e0f2fe
SOFT_BLUE = (125, 211, 252)  # #7dd3fc
MUTED_BLUE = (148, 184, 218)
WHITE = (248, 250, 252)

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


def load_font(candidates: list[str], size: int, index: int = 0) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for path in candidates:
        p = Path(path)
        if not p.exists():
            continue
        try:
            if p.suffix.lower() == ".ttc":
                # HelveticaNeue.ttc index 1 is often Bold when available; fall back to 0.
                try:
                    return ImageFont.truetype(str(p), size, index=index)
                except OSError:
                    return ImageFont.truetype(str(p), size, index=0)
            return ImageFont.truetype(str(p), size)
        except OSError:
            continue
    return ImageFont.load_default()


def linear_gradient(w: int, h: int, c0: tuple[int, int, int], c1: tuple[int, int, int], diagonal: bool = False) -> Image.Image:
    base = Image.new("RGB", (w, h))
    px = base.load()
    if diagonal:
        denom = max(1, w + h - 2)
        for y in range(h):
            for x in range(w):
                t = (x + y) / denom
                px[x, y] = (
                    int(c0[0] + (c1[0] - c0[0]) * t),
                    int(c0[1] + (c1[1] - c0[1]) * t),
                    int(c0[2] + (c1[2] - c0[2]) * t),
                )
    else:
        denom = max(1, h - 1)
        for y in range(h):
            t = y / denom
            col = (
                int(c0[0] + (c1[0] - c0[0]) * t),
                int(c0[1] + (c1[1] - c0[1]) * t),
                int(c0[2] + (c1[2] - c0[2]) * t),
            )
            for x in range(w):
                px[x, y] = col
    return base


def fast_vertical_gradient(w: int, h: int, c0: tuple[int, int, int], c1: tuple[int, int, int], c_mid: tuple[int, int, int] | None = None) -> Image.Image:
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


def add_radial_glow(canvas: Image.Image, cx: float, cy: float, radius: float, color: tuple[int, int, int], max_alpha: int) -> None:
    w, h = canvas.size
    glow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(glow)
    steps = 40
    for i in range(steps, 0, -1):
        frac = i / steps
        r = radius * frac
        # Smooth falloff (quadratic-ish)
        a = int(max_alpha * ((1.0 - frac) ** 1.8) * 0.22 + (max_alpha / steps) * (1.0 - frac * 0.65))
        d.ellipse([cx - r, cy - r, cx + r, cy + r], fill=(*color, min(255, max(0, a))))
    glow = glow.filter(ImageFilter.GaussianBlur(radius=max(2.0, radius * 0.08)))
    canvas.alpha_composite(glow)


def add_starfield(canvas: Image.Image, seed: int, count: int, max_y_frac: float = 0.85) -> None:
    rng = random.Random(seed)
    w, h = canvas.size
    stars = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(stars)
    for _ in range(count):
        x = rng.uniform(0, w)
        y = rng.uniform(0, h * max_y_frac)
        r = rng.uniform(0.8, 2.6) * SS
        alpha = rng.randint(45, 180)
        tint = rng.choice([(224, 242, 254), (186, 230, 253), (255, 255, 255)])
        d.ellipse([x - r, y - r, x + r, y + r], fill=(*tint, alpha))
    canvas.alpha_composite(stars)


def draw_screen_panel(
    canvas: Image.Image,
    cx: float,
    cy: float,
    pw: float,
    ph: float,
    skew_y: float,
    border_color: tuple[int, int, int, int],
    fill_color: tuple[int, int, int, int],
    line_width: int,
    glow: bool = True,
) -> None:
    """Draw a perspective-skewed translucent floating lobby screen."""
    w, h = canvas.size
    layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    d = ImageDraw.Draw(layer)
    x0, x1 = cx - pw / 2, cx + pw / 2
    pts = [
        (x0, cy - ph / 2 - skew_y),
        (x1, cy - ph / 2 + skew_y),
        (x1, cy + ph / 2 - skew_y),
        (x0, cy + ph / 2 + skew_y),
    ]
    d.polygon(pts, fill=fill_color, outline=border_color, width=line_width)
    # Inner horizontal reflection line near top
    top_l = (x0 + pw * 0.08, (cy - ph / 2 - skew_y) + ph * 0.14)
    top_r = (x1 - pw * 0.08, (cy - ph / 2 + skew_y) + ph * 0.14)
    d.line([top_l, top_r], fill=(*CYAN_BRIGHT, min(255, border_color[3] // 2)), width=max(1, line_width // 2))
    # Subtle content bars suggesting a shared window
    for frac, length in [(0.38, 0.56), (0.54, 0.72), (0.70, 0.42)]:
        t_left, t_right = 0.12, 0.12 + length
        p_top_l = (x0 + (x1 - x0) * t_left, (cy - ph / 2 - skew_y) + (2 * skew_y) * t_left)
        p_bot_l = (x0 + (x1 - x0) * t_left, (cy + ph / 2 + skew_y) - (2 * skew_y) * t_left)
        p_top_r = (x0 + (x1 - x0) * t_right, (cy - ph / 2 - skew_y) + (2 * skew_y) * t_right)
        p_bot_r = (x0 + (x1 - x0) * t_right, (cy + ph / 2 + skew_y) - (2 * skew_y) * t_right)
        a_pt = (p_top_l[0], p_top_l[1] + (p_bot_l[1] - p_top_l[1]) * frac)
        b_pt = (p_top_r[0], p_top_r[1] + (p_bot_r[1] - p_top_r[1]) * frac)
        d.line([a_pt, b_pt], fill=(*SOFT_BLUE, max(20, border_color[3] // 4)), width=max(2, int(ph * 0.045)))

    if glow:
        halo = layer.filter(ImageFilter.GaussianBlur(radius=max(3.0, line_width * 2.2)))
        canvas.alpha_composite(halo)
    canvas.alpha_composite(layer)


def draw_visor_emblem(canvas: Image.Image, cx: float, cy: float, size: float, show_screens: bool = True) -> None:
    """Draw the signature twin-screen + glowing cyan VR visor emblem."""
    w, h = canvas.size
    if show_screens:
        # Two angled translucent co-watch screens floating behind the visor, wrapping inward.
        sw = size * 0.50
        sh = size * 0.34
        dx = size * 0.27
        dy = -size * 0.16
        draw_screen_panel(
            canvas,
            cx - dx,
            cy + dy,
            sw,
            sh,
            skew_y=size * 0.045,
            border_color=(*CYAN_BRIGHT, 195),
            fill_color=(14, 165, 233, 44),
            line_width=max(2, int(size * 0.016)),
        )
        draw_screen_panel(
            canvas,
            cx + dx,
            cy + dy,
            sw,
            sh,
            skew_y=-size * 0.045,
            border_color=(*SOFT_BLUE, 195),
            fill_color=(56, 189, 248, 40),
            line_width=max(2, int(size * 0.016)),
        )

    # Outer cyan visor body glow
    glow_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow_layer)
    vw = size * 0.78
    vh = size * 0.44
    vy = cy + size * 0.09 if show_screens else cy
    r = vh * 0.42
    outer = [cx - vw / 2, vy - vh / 2, cx + vw / 2, vy + vh / 2]
    gd.rounded_rectangle(outer, radius=r, fill=(*CYAN, 110))
    glow_layer = glow_layer.filter(ImageFilter.GaussianBlur(radius=max(4.0, size * 0.055)))
    canvas.alpha_composite(glow_layer)

    # Main visor silhouette (rounded shell with crisp bright ice/cyan rim)
    visor = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    vd = ImageDraw.Draw(visor)

    # Subtle side strap nubs
    nub_w = size * 0.07
    nub_h = vh * 0.34
    vd.rounded_rectangle(
        [cx - vw / 2 - nub_w * 0.55, vy - nub_h / 2, cx - vw / 2 + nub_w * 0.6, vy + nub_h / 2],
        radius=nub_w * 0.35,
        fill=(14, 165, 233, 210),
    )
    vd.rounded_rectangle(
        [cx + vw / 2 - nub_w * 0.6, vy - nub_h / 2, cx + vw / 2 + nub_w * 0.55, vy + nub_h / 2],
        radius=nub_w * 0.35,
        fill=(14, 165, 233, 210),
    )

    # Outer rim shell
    vd.rounded_rectangle(outer, radius=r, fill=(10, 26, 52, 250), outline=(*CYAN_BRIGHT, 255), width=max(3, int(size * 0.032)))

    # Inner dark lens cavity
    pad = size * 0.048
    inner = [cx - vw / 2 + pad, vy - vh / 2 + pad, cx + vw / 2 - pad, vy + vh / 2 - pad]
    vd.rounded_rectangle(inner, radius=r * 0.72, fill=(6, 13, 26, 255), outline=(14, 165, 233, 140), width=max(2, int(size * 0.012)))

    # Nose bridge notch carved smoothly at bottom center with clean rounded mask
    notch_w = vw * 0.22
    notch_h = vh * 0.28
    # Draw outer visor shell as a clean rounded mask minus a smooth nose arch
    shell_mask = Image.new("L", (w, h), 0)
    smd = ImageDraw.Draw(shell_mask)
    smd.rounded_rectangle(outer, radius=r, fill=255)
    smd.pieslice(
        [cx - notch_w * 0.52, vy + vh / 2 - notch_h, cx + notch_w * 0.52, vy + vh / 2 + notch_h * 1.15],
        start=180,
        end=360,
        fill=0,
    )
    # Replace visor with smooth sleek curved glass shell
    visor = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    fill_img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    fd_v = ImageDraw.Draw(fill_img)
    fd_v.rounded_rectangle(
        [cx - vw / 2 - nub_w * 0.55, vy - nub_h / 2, cx - vw / 2 + nub_w * 0.6, vy + nub_h / 2],
        radius=nub_w * 0.35,
        fill=(14, 165, 233, 215),
    )
    fd_v.rounded_rectangle(
        [cx + vw / 2 - nub_w * 0.6, vy - nub_h / 2, cx + vw / 2 + nub_w * 0.55, vy + nub_h / 2],
        radius=nub_w * 0.35,
        fill=(14, 165, 233, 215),
    )
    visor.alpha_composite(fill_img)

    body = Image.new("RGBA", (w, h), (8, 22, 46, 250))
    # Subtle inner glass gradient glow inside visor cavity
    cavity_glow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    cgd = ImageDraw.Draw(cavity_glow)
    cgd.rounded_rectangle(inner, radius=r * 0.72, fill=(14, 165, 233, 52))
    cavity_glow = cavity_glow.filter(ImageFilter.GaussianBlur(radius=max(3.0, size * 0.04)))
    body.alpha_composite(cavity_glow)
    visor.paste(body, (0, 0), shell_mask)

    # Crisp rim stroke derived from shell_mask dilation difference on tight bbox (fast & smooth)
    rim_w = max(3, int(size * 0.032) | 1)
    half_r = rim_w // 2
    bbox = shell_mask.getbbox()
    if bbox is not None:
        pad_b = rim_w + 2
        bx0, by0 = max(0, bbox[0] - pad_b), max(0, bbox[1] - pad_b)
        bx1, by1 = min(w, bbox[2] + pad_b), min(h, bbox[3] + pad_b)
        crop_m = shell_mask.crop((bx0, by0, bx1, by1))
        # Using a smaller odd box via resize/Chops is way faster than huge MaxFilter.
        scale_f = 2 if half_r > 8 else 1
        sm_w = max(1, crop_m.width // scale_f)
        sm_h = max(1, crop_m.height // scale_f)
        sm = crop_m.resize((sm_w, sm_h), Image.Resampling.BILINEAR)
        k = max(3, (max(1, rim_w // scale_f) | 1))
        e_out = sm.filter(ImageFilter.MaxFilter(size=k)).resize(crop_m.size, Image.Resampling.BILINEAR)
        e_in = sm.filter(ImageFilter.MinFilter(size=k)).resize(crop_m.size, Image.Resampling.BILINEAR)
        rim_crop = Image.composite(Image.new("L", crop_m.size, 0), e_out, e_in)
        rim_col = Image.new("RGBA", crop_m.size, (*CYAN_BRIGHT, 255))
        visor.paste(rim_col, (bx0, by0), rim_crop)

    # Sleek translucent horizontal optics bands inside visor (no cartoon eyes!)
    lens_layer = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    ld = ImageDraw.Draw(lens_layer)
    lw = vw * 0.28
    lh = vh * 0.32
    lens_dx = vw * 0.195
    lens_y = vy - vh * 0.04
    for sx in (-1, 1):
        lx = cx + sx * lens_dx
        box = [lx - lw / 2, lens_y - lh / 2, lx + lw / 2, lens_y + lh / 2]
        ld.rounded_rectangle(box, radius=lh * 0.48, fill=(*CYAN, 175), outline=(*ICE, 210), width=max(2, int(size * 0.012)))
    lens_halo = lens_layer.filter(ImageFilter.GaussianBlur(radius=max(4.0, size * 0.042)))
    visor.alpha_composite(lens_halo)
    visor.alpha_composite(lens_layer)

    # Top sleek visor glass reflection arc
    vd2 = ImageDraw.Draw(visor)
    vd2.arc(
        [cx - vw * 0.38, vy - vh * 0.41, cx + vw * 0.38, vy + vh * 0.06],
        start=202,
        end=338,
        fill=(255, 255, 255, 130),
        width=max(2, int(size * 0.016)),
    )

    canvas.alpha_composite(visor)


def draw_text_with_shadow(
    canvas: Image.Image,
    xy: tuple[float, float],
    text: str,
    font: ImageFont.FreeTypeFont | ImageFont.ImageFont,
    fill: tuple[int, int, int, int],
    anchor: str = "mm",
    shadow_offset: tuple[int, int] = (0, 6),
    shadow_blur: float = 10.0,
    shadow_alpha: int = 160,
    tracking: float = 0.0,
) -> float:
    """Render text with optional letter spacing and soft drop shadow. Returns total width."""
    w, h = canvas.size
    shadow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    fg = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    sd = ImageDraw.Draw(shadow)
    fd = ImageDraw.Draw(fg)

    if tracking <= 0.0:
        bbox = fd.textbbox((0, 0), text, font=font)
        tw = bbox[2] - bbox[0]
        sd.text((xy[0] + shadow_offset[0], xy[1] + shadow_offset[1]), text, font=font, fill=(0, 6, 18, shadow_alpha), anchor=anchor)
        fd.text(xy, text, font=font, fill=fill, anchor=anchor)
    else:
        widths = []
        for ch in text:
            bb = fd.textbbox((0, 0), ch, font=font)
            adv = fd.textlength(ch, font=font) if hasattr(fd, "textlength") else (bb[2] - bb[0])
            widths.append(adv)
        tw = sum(widths) + tracking * max(0, len(text) - 1)
        if anchor.startswith("m"):
            x = xy[0] - tw / 2
        elif anchor.startswith("r"):
            x = xy[0] - tw
        else:
            x = xy[0]
        v_anchor = "l" + anchor[1]
        for ch, cw in zip(text, widths):
            sd.text((x + shadow_offset[0], xy[1] + shadow_offset[1]), ch, font=font, fill=(0, 6, 18, shadow_alpha), anchor=v_anchor)
            fd.text((x, xy[1]), ch, font=font, fill=fill, anchor=v_anchor)
            x += cw + tracking

    shadow = shadow.filter(ImageFilter.GaussianBlur(radius=shadow_blur))
    canvas.alpha_composite(shadow)
    canvas.alpha_composite(fg)
    return tw


def make_icon() -> None:
    size = 256 * SS
    canvas = Image.new("RGBA", (size, size), (0, 0, 0, 0))

    # Rounded-square tile background with diagonal cosmic gradient
    bg = linear_gradient(size, size, (16, 40, 74), (6, 13, 27), diagonal=True).convert("RGBA")
    add_radial_glow(bg, size * 0.5, size * 0.36, size * 0.58, CYAN, 150)

    mask = Image.new("L", (size, size), 0)
    md = ImageDraw.Draw(mask)
    margin = int(size * 0.04)
    radius = int(size * 0.22)
    md.rounded_rectangle([margin, margin, size - margin, size - margin], radius=radius, fill=255)
    canvas.paste(bg, (0, 0), mask)

    # Crisp subtle cyan tile border
    bd = ImageDraw.Draw(canvas)
    bd.rounded_rectangle(
        [margin, margin, size - margin, size - margin],
        radius=radius,
        outline=(*CYAN_BRIGHT, 145),
        width=max(3, int(size * 0.022)),
    )

    # Emblem large and crisp for small Steam list/dashboard sizes
    draw_visor_emblem(canvas, size * 0.5, size * 0.50, size * 0.78, show_screens=True)

    out = canvas.resize((256, 256), Image.Resampling.LANCZOS)
    out.save(OUT_DIR / "icon.png", "PNG")


def make_grid() -> None:
    w, h = 600 * SS, 900 * SS
    canvas = fast_vertical_gradient(w, h, NAVY_TOP, (6, 12, 24), c_mid=NAVY_MID).convert("RGBA")
    add_starfield(canvas, seed=101, count=95, max_y_frac=0.80)
    add_radial_glow(canvas, w * 0.5, h * 0.39, w * 0.62, CYAN, 165)
    add_radial_glow(canvas, w * 0.5, h * 0.90, w * 0.55, (14, 116, 180), 70)

    # Subtle frame border lines
    d = ImageDraw.Draw(canvas)
    d.rectangle([18 * SS, 18 * SS, w - 18 * SS, h - 18 * SS], outline=(*CYAN_BRIGHT, 48), width=2 * SS)

    # Emblem upper 60%
    draw_visor_emblem(canvas, w * 0.5, h * 0.39, w * 0.74, show_screens=True)

    # Title typography
    title_font = load_font(BOLD_FONTS, 74 * SS, index=1)
    tw = draw_text_with_shadow(
        canvas,
        (w * 0.5, h * 0.72),
        "VR LOBBY",
        title_font,
        (*WHITE, 255),
        anchor="mm",
        shadow_offset=(0, 5 * SS),
        shadow_blur=8 * SS,
        shadow_alpha=185,
        tracking=4 * SS,
    )

    # Thin cyan accent rule
    bar_w = min(w * 0.56, tw * 0.72)
    bar_y = h * 0.785
    d2 = ImageDraw.Draw(canvas)
    d2.rounded_rectangle(
        [w * 0.5 - bar_w / 2, bar_y - 2 * SS, w * 0.5 + bar_w / 2, bar_y + 2 * SS],
        radius=2 * SS,
        fill=(*CYAN_BRIGHT, 220),
    )

    sub_font = load_font(REGULAR_FONTS, 24 * SS, index=0)
    draw_text_with_shadow(
        canvas,
        (w * 0.5, h * 0.835),
        "P2P VR HANGOUT",
        sub_font,
        (*MUTED_BLUE, 235),
        anchor="mm",
        shadow_offset=(0, 2 * SS),
        shadow_blur=4 * SS,
        shadow_alpha=130,
        tracking=5 * SS,
    )

    out = canvas.convert("RGB").resize((600, 900), Image.Resampling.LANCZOS)
    out.save(OUT_DIR / "grid.png", "PNG")


def make_wide() -> None:
    w, h = 920 * SS, 430 * SS
    canvas = fast_vertical_gradient(w, h, NAVY_TOP, NAVY_BOT, c_mid=(10, 23, 44)).convert("RGBA")
    add_starfield(canvas, seed=202, count=85, max_y_frac=0.92)
    add_radial_glow(canvas, w * 0.25, h * 0.50, h * 0.78, CYAN, 160)
    add_radial_glow(canvas, w * 0.72, h * 0.58, h * 0.65, (14, 116, 180), 65)

    # Subtle outer frame border
    d = ImageDraw.Draw(canvas)
    d.rectangle([14 * SS, 14 * SS, w - 14 * SS, h - 14 * SS], outline=(*CYAN_BRIGHT, 42), width=2 * SS)

    # Emblem on left
    draw_visor_emblem(canvas, w * 0.255, h * 0.50, h * 0.74, show_screens=True)

    # Wordmark on right
    tx = w * 0.455
    title_font = load_font(BOLD_FONTS, 78 * SS, index=1)
    tw = draw_text_with_shadow(
        canvas,
        (tx, h * 0.45),
        "VR LOBBY",
        title_font,
        (*WHITE, 255),
        anchor="lm",
        shadow_offset=(0, 5 * SS),
        shadow_blur=8 * SS,
        shadow_alpha=185,
        tracking=3 * SS,
    )

    bar_w = min(w * 0.42, tw * 0.82)
    bar_y = h * 0.565
    d2 = ImageDraw.Draw(canvas)
    d2.rounded_rectangle([tx, bar_y - 2 * SS, tx + bar_w, bar_y + 2 * SS], radius=2 * SS, fill=(*CYAN_BRIGHT, 225))

    sub_font = load_font(REGULAR_FONTS, 27 * SS, index=0)
    draw_text_with_shadow(
        canvas,
        (tx, h * 0.65),
        "P2P VR Hangout",
        sub_font,
        (*MUTED_BLUE, 240),
        anchor="lm",
        shadow_offset=(0, 2 * SS),
        shadow_blur=4 * SS,
        shadow_alpha=135,
        tracking=2 * SS,
    )

    out = canvas.convert("RGB").resize((920, 430), Image.Resampling.LANCZOS)
    out.save(OUT_DIR / "wide.png", "PNG")


def make_hero() -> None:
    """Atmospheric hero banner with NO title text (Steam overlays logo.png)."""
    w, h = 1920 * SS, 620 * SS
    canvas = fast_vertical_gradient(w, h, (5, 11, 24), (11, 28, 54), c_mid=(9, 21, 42)).convert("RGBA")
    add_starfield(canvas, seed=303, count=210, max_y_frac=0.72)

    # Soft horizon glow band
    add_radial_glow(canvas, w * 0.50, h * 0.78, w * 0.34, CYAN, 120)
    add_radial_glow(canvas, w * 0.22, h * 0.48, h * 0.72, (14, 130, 210), 85)
    add_radial_glow(canvas, w * 0.78, h * 0.48, h * 0.72, (37, 99, 235), 75)

    # Subtle perspective floor grid in bottom quarter
    grid = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    gd = ImageDraw.Draw(grid)
    horizon_y = int(h * 0.72)
    gd.line([(0, horizon_y), (w, horizon_y)], fill=(*CYAN_BRIGHT, 75), width=2 * SS)
    vp_x = w * 0.5
    for i in range(-14, 15):
        bx = vp_x + i * (w * 0.13)
        gd.line([(vp_x + i * 24 * SS, horizon_y), (bx, h)], fill=(*CYAN, 42), width=2 * SS)
    for k in range(1, 8):
        t = (k / 7.0) ** 1.7
        gy = int(horizon_y + (h - horizon_y) * t)
        alpha = int(20 + 50 * t)
        gd.line([(0, gy), (w, gy)], fill=(*CYAN_BRIGHT, alpha), width=max(1, int(1.5 * SS)))
    grid = grid.filter(ImageFilter.GaussianBlur(radius=0.8 * SS))
    canvas.alpha_composite(grid)

    # Twin floating translucent lobby screens wrapping inward around the viewer (center open for logo.png)
    draw_screen_panel(
        canvas,
        w * 0.20,
        h * 0.44,
        w * 0.22,
        h * 0.44,
        skew_y=h * 0.065,
        border_color=(*CYAN_BRIGHT, 165),
        fill_color=(14, 165, 233, 28),
        line_width=3 * SS,
    )
    draw_screen_panel(
        canvas,
        w * 0.80,
        h * 0.44,
        w * 0.22,
        h * 0.44,
        skew_y=-h * 0.065,
        border_color=(*SOFT_BLUE, 165),
        fill_color=(56, 189, 248, 26),
        line_width=3 * SS,
    )

    # Soft bottom vignette for clean Steam UI legibility
    vig = Image.new("RGBA", (1, h), (0, 0, 0, 0))
    for y in range(h):
        t = y / max(1, h - 1)
        a = int(130 * ((t - 0.55) / 0.45) ** 1.5) if t > 0.55 else 0
        vig.putpixel((0, y), (4, 9, 19, a))
    canvas.alpha_composite(vig.resize((w, h), Image.Resampling.BILINEAR))

    out = canvas.convert("RGB").resize((1920, 620), Image.Resampling.LANCZOS)
    out.save(OUT_DIR / "hero.png", "PNG")


def make_logo() -> None:
    """Transparent RGBA logo overlaid on hero.png in Steam details view."""
    w, h = 1280 * SS, 480 * SS
    canvas = Image.new("RGBA", (w, h), (0, 0, 0, 0))

    # Compact glowing visor mark on left of wordmark, centered as a unit
    emblem_size = h * 0.44
    font = load_font(BOLD_FONTS, 146 * SS, index=1)
    tmp_draw = ImageDraw.Draw(canvas)
    text = "VR LOBBY"
    tracking = 8 * SS
    text_w = sum(tmp_draw.textlength(ch, font=font) for ch in text) + tracking * (len(text) - 1)
    gap = 46 * SS
    visor_w = emblem_size * 0.84
    group_w = visor_w + gap + text_w
    start_x = (w - group_w) / 2
    cy = h * 0.50

    draw_visor_emblem(canvas, start_x + visor_w / 2, cy, emblem_size, show_screens=False)

    tx = start_x + visor_w + gap
    draw_text_with_shadow(
        canvas,
        (tx, cy - 4 * SS),
        text,
        font,
        (*WHITE, 255),
        anchor="lm",
        shadow_offset=(0, 8 * SS),
        shadow_blur=14 * SS,
        shadow_alpha=210,
        tracking=tracking,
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
