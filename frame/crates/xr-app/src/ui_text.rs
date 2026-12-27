//! Lightweight 8x8 ASCII bitmap font rasterizer and dirty-tracked 1024x1024 RGBA8
//! Vulkan sign atlas for the VR Fallback Notice Board and in-world floating signs.

pub const ATLAS_WIDTH: usize = 1024;
pub const ATLAS_HEIGHT: usize = 1024;
pub const ATLAS_BYTES: usize = ATLAS_WIDTH * ATLAS_HEIGHT * 4;

pub const BOARD_HEIGHT_PX: usize = 384;
pub const CARD_WIDTH_PX: usize = 512;
pub const CARD_HEIGHT_PX: usize = 80;
pub const CARD_COLS: usize = 2;
pub const CARD_ROWS: usize = 8;
pub const MAX_SIGN_CARDS: usize = CARD_COLS * CARD_ROWS; // 16

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignCardSpec {
    pub text: String,
    pub amber: bool,
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SignQuad {
    pub position: [f32; 3],
    pub rotation: [f32; 4],
    pub width_m: f32,
    pub height_m: f32,
    /// `[u0, v0, u1, v1]` in `[0, 1]`, with `v0` at top of image.
    pub uv_rect: [f32; 4],
    pub tint: [f32; 4],
}

pub fn board_uv_rect() -> [f32; 4] {
    [0.0, 0.0, 1.0, BOARD_HEIGHT_PX as f32 / ATLAS_HEIGHT as f32]
}

pub fn card_uv_rect(slot: usize) -> [f32; 4] {
    let s = slot.min(MAX_SIGN_CARDS - 1);
    let col = s % CARD_COLS;
    let row = s / CARD_COLS;
    let x0 = col * CARD_WIDTH_PX;
    let y0 = BOARD_HEIGHT_PX + row * CARD_HEIGHT_PX;
    let x1 = x0 + CARD_WIDTH_PX;
    let y1 = y0 + CARD_HEIGHT_PX;
    [
        x0 as f32 / ATLAS_WIDTH as f32,
        y0 as f32 / ATLAS_HEIGHT as f32,
        x1 as f32 / ATLAS_WIDTH as f32,
        y1 as f32 / ATLAS_HEIGHT as f32,
    ]
}

/// CPU-side RGBA8 atlas that only re-rasterizes when board/card text actually changes.
pub struct SignAtlas {
    pixels: Vec<u8>,
    last_hash: u64,
    initialized: bool,
}

impl Default for SignAtlas {
    fn default() -> Self {
        Self::new()
    }
}

impl SignAtlas {
    pub fn new() -> Self {
        Self {
            pixels: vec![0u8; ATLAS_BYTES],
            last_hash: 0,
            initialized: false,
        }
    }

    /// Returns `Some(&rgba_bytes)` when content changed and needs GPU upload.
    pub fn rebuild_if_dirty(&mut self, board_lines: &[String], cards: &[SignCardSpec]) -> Option<&[u8]> {
        let hash = content_hash(board_lines, cards);
        if self.initialized && hash == self.last_hash {
            return None;
        }
        self.last_hash = hash;
        self.initialized = true;
        self.pixels.fill(0);

        if !board_lines.is_empty() {
            self.draw_board(board_lines);
        }
        for (i, card) in cards.iter().take(MAX_SIGN_CARDS).enumerate() {
            let col = i % CARD_COLS;
            let row = i / CARD_COLS;
            self.draw_card(col * CARD_WIDTH_PX, BOARD_HEIGHT_PX + row * CARD_HEIGHT_PX, card);
        }
        Some(&self.pixels)
    }

    fn draw_board(&mut self, lines: &[String]) {
        let w = ATLAS_WIDTH;
        let h = BOARD_HEIGHT_PX;
        let bg = [14, 18, 28, 236];
        let amber = [245, 158, 11, 255];
        let dark = [20, 16, 10, 255];
        let text_col = [244, 248, 252, 255];
        let sub_col = [253, 224, 71, 255];

        self.fill_rect(0, 0, w, h, bg);
        self.fill_rect(0, 0, w, 52, amber);
        // Subtle hazard diagonal stripe along bottom bar.
        for x in 0..w {
            let stripe = ((x / 20) % 2) == 0;
            let c = if stripe { amber } else { dark };
            self.fill_rect(x, h - 10, 1, 10, c);
        }
        // Crisp 4px amber border.
        self.fill_rect(0, 0, 4, h, amber);
        self.fill_rect(w - 4, 0, 4, h, amber);

        self.draw_text(
            24,
            14,
            "[!] FRAME CLIENT: UNSUPPORTED PROTOCOL FEATURES",
            2,
            dark,
            w - 24,
        );

        let wrapped = wrap_lines(lines, 58, 10);
        let mut y = 68;
        for line in wrapped {
            let col = if line.starts_with('[') || line.starts_with('!') {
                sub_col
            } else {
                text_col
            };
            self.draw_text(24, y, &line, 2, col, w - 24);
            y += 29;
            if y + 18 >= h - 14 {
                break;
            }
        }
    }

    fn draw_card(&mut self, x0: usize, y0: usize, card: &SignCardSpec) {
        let pad_x = 6;
        let pad_y = 6;
        let rx = x0 + pad_x;
        let ry = y0 + pad_y;
        let rw = CARD_WIDTH_PX - pad_x * 2;
        let rh = CARD_HEIGHT_PX - pad_y * 2;

        let (bg, border, fg) = if card.amber {
            ([30, 20, 12, 236], [245, 158, 11, 255], [254, 240, 138, 255])
        } else {
            ([12, 22, 38, 220], [125, 211, 252, 255], [234, 243, 252, 255])
        };

        self.fill_rect(rx, ry, rw, rh, bg);
        self.fill_rect(rx, ry, rw, 3, border);
        self.fill_rect(rx, ry + rh - 3, rw, 3, border);
        self.fill_rect(rx, ry, 3, rh, border);
        self.fill_rect(rx + rw - 3, ry, 3, rh, border);

        let raw_lines: Vec<String> = card.text.lines().map(str::to_string).collect();
        let wrapped = wrap_lines(&raw_lines, 29, 2);
        let line_h = 24;
        let total_h = wrapped.len().max(1) * line_h;
        let mut ty = ry + (rh.saturating_sub(total_h)) / 2 + 4;
        for line in wrapped {
            self.draw_text(rx + 14, ty, &line, 2, fg, rx + rw - 10);
            ty += line_h;
        }
    }

    fn fill_rect(&mut self, x: usize, y: usize, w: usize, h: usize, rgba: [u8; 4]) {
        let x_end = (x + w).min(ATLAS_WIDTH);
        let y_end = (y + h).min(ATLAS_HEIGHT);
        for py in y..y_end {
            let row_off = py * ATLAS_WIDTH;
            for px in x..x_end {
                let idx = (row_off + px) * 4;
                self.pixels[idx..idx + 4].copy_from_slice(&rgba);
            }
        }
    }

    fn draw_text(
        &mut self,
        x: usize,
        y: usize,
        text: &str,
        scale: usize,
        rgba: [u8; 4],
        max_x: usize,
    ) {
        let mut cx = x;
        let advance = 8 * scale;
        for ch in text.chars() {
            if cx + advance > max_x {
                break;
            }
            let ascii = if ch.is_ascii() { ch as u8 } else { b'?' };
            let glyph = glyph_8x8(ascii);
            for (row, &bits) in glyph.iter().enumerate() {
                for col in 0..8usize {
                    if (bits & (0x80 >> col)) != 0 {
                        self.fill_rect(cx + col * scale, y + row * scale, scale, scale, rgba);
                    }
                }
            }
            cx += advance;
        }
    }
}

fn content_hash(board_lines: &[String], cards: &[SignCardSpec]) -> u64 {
    let mut h: u64 = 0xcbf29ce484222325;
    let mix = |h: &mut u64, bytes: &[u8]| {
        for &b in bytes {
            *h ^= b as u64;
            *h = h.wrapping_mul(0x100000001b3);
        }
    };
    mix(&mut h, &(board_lines.len() as u32).to_le_bytes());
    for l in board_lines {
        mix(&mut h, l.as_bytes());
        mix(&mut h, &[0xFF]);
    }
    mix(&mut h, &(cards.len() as u32).to_le_bytes());
    for c in cards {
        mix(&mut h, &[u8::from(c.amber)]);
        mix(&mut h, c.text.as_bytes());
        mix(&mut h, &[0xFE]);
    }
    h
}

pub fn wrap_lines(lines: &[String], max_cols: usize, max_lines: usize) -> Vec<String> {
    let mut out = Vec::new();
    for raw in lines {
        let trimmed = raw.trim();
        if trimmed.is_empty() {
            continue;
        }
        let mut cur = String::new();
        for word in trimmed.split_whitespace() {
            if cur.is_empty() {
                if word.chars().count() <= max_cols {
                    cur.push_str(word);
                } else {
                    let mut rest = word;
                    while !rest.is_empty() {
                        let take: String = rest.chars().take(max_cols).collect();
                        let len = take.len();
                        out.push(take);
                        if out.len() >= max_lines {
                            return out;
                        }
                        rest = &rest[len..];
                    }
                }
            } else if cur.chars().count() + 1 + word.chars().count() <= max_cols {
                cur.push(' ');
                cur.push_str(word);
            } else {
                out.push(std::mem::take(&mut cur));
                if out.len() >= max_lines {
                    return out;
                }
                if word.chars().count() <= max_cols {
                    cur.push_str(word);
                } else {
                    cur = word.chars().take(max_cols).collect();
                }
            }
        }
        if !cur.is_empty() {
            out.push(cur);
            if out.len() >= max_lines {
                return out;
            }
        }
    }
    out
}

/// MSB-left 8x8 ASCII bitmap font (`0x20..=0x7E`, 95 glyphs).
fn glyph_8x8(ch: u8) -> [u8; 8] {
    let idx = if (0x20..=0x7E).contains(&ch) {
        (ch - 0x20) as usize
    } else {
        (b'?' - 0x20) as usize
    };
    FONT_8X8[idx]
}

const FONT_8X8: [[u8; 8]; 95] = [
    [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], // ' '
    [0x18, 0x3C, 0x3C, 0x18, 0x18, 0x00, 0x18, 0x00], // '!'
    [0x36, 0x36, 0x14, 0x00, 0x00, 0x00, 0x00, 0x00], // '"'
    [0x36, 0x36, 0x7F, 0x36, 0x7F, 0x36, 0x36, 0x00], // '#'
    [0x0C, 0x3E, 0x03, 0x1E, 0x30, 0x1F, 0x0C, 0x00], // '$'
    [0x00, 0x63, 0x33, 0x18, 0x0C, 0x66, 0x63, 0x00], // '%'
    [0x1C, 0x36, 0x1C, 0x6E, 0x3B, 0x33, 0x6E, 0x00], // '&'
    [0x0C, 0x0C, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00], // '\''
    [0x0C, 0x18, 0x30, 0x30, 0x30, 0x18, 0x0C, 0x00], // '('
    [0x30, 0x18, 0x0C, 0x0C, 0x0C, 0x18, 0x30, 0x00], // ')'
    [0x00, 0x66, 0x3C, 0xFF, 0x3C, 0x66, 0x00, 0x00], // '*'
    [0x00, 0x18, 0x18, 0x7E, 0x18, 0x18, 0x00, 0x00], // '+'
    [0x00, 0x00, 0x00, 0x00, 0x00, 0x18, 0x18, 0x30], // ','
    [0x00, 0x00, 0x00, 0x7E, 0x00, 0x00, 0x00, 0x00], // '-'
    [0x00, 0x00, 0x00, 0x00, 0x00, 0x18, 0x18, 0x00], // '.'
    [0x03, 0x06, 0x0C, 0x18, 0x30, 0x60, 0x40, 0x00], // '/'
    [0x3C, 0x66, 0x6E, 0x76, 0x66, 0x66, 0x3C, 0x00], // '0'
    [0x18, 0x38, 0x18, 0x18, 0x18, 0x18, 0x7E, 0x00], // '1'
    [0x3C, 0x66, 0x06, 0x1C, 0x30, 0x66, 0x7E, 0x00], // '2'
    [0x3C, 0x66, 0x06, 0x1C, 0x06, 0x66, 0x3C, 0x00], // '3'
    [0x0C, 0x1C, 0x3C, 0x6C, 0x7E, 0x0C, 0x0C, 0x00], // '4'
    [0x7E, 0x60, 0x7C, 0x06, 0x06, 0x66, 0x3C, 0x00], // '5'
    [0x1C, 0x30, 0x60, 0x7C, 0x66, 0x66, 0x3C, 0x00], // '6'
    [0x7E, 0x66, 0x0C, 0x18, 0x18, 0x18, 0x18, 0x00], // '7'
    [0x3C, 0x66, 0x66, 0x3C, 0x66, 0x66, 0x3C, 0x00], // '8'
    [0x3C, 0x66, 0x66, 0x3E, 0x06, 0x0C, 0x38, 0x00], // '9'
    [0x00, 0x18, 0x18, 0x00, 0x00, 0x18, 0x18, 0x00], // ':'
    [0x00, 0x18, 0x18, 0x00, 0x00, 0x18, 0x18, 0x30], // ';'
    [0x06, 0x0C, 0x18, 0x30, 0x18, 0x0C, 0x06, 0x00], // '<'
    [0x00, 0x00, 0x7E, 0x00, 0x7E, 0x00, 0x00, 0x00], // '='
    [0x60, 0x30, 0x18, 0x0C, 0x18, 0x30, 0x60, 0x00], // '>'
    [0x3C, 0x66, 0x0C, 0x18, 0x18, 0x00, 0x18, 0x00], // '?'
    [0x3C, 0x66, 0x6E, 0x6A, 0x6E, 0x60, 0x3C, 0x00], // '@'
    [0x18, 0x3C, 0x66, 0x66, 0x7E, 0x66, 0x66, 0x00], // 'A'
    [0x7C, 0x66, 0x66, 0x7C, 0x66, 0x66, 0x7C, 0x00], // 'B'
    [0x3C, 0x66, 0x60, 0x60, 0x60, 0x66, 0x3C, 0x00], // 'C'
    [0x78, 0x6C, 0x66, 0x66, 0x66, 0x6C, 0x78, 0x00], // 'D'
    [0x7E, 0x60, 0x60, 0x7C, 0x60, 0x60, 0x7E, 0x00], // 'E'
    [0x7E, 0x60, 0x60, 0x7C, 0x60, 0x60, 0x60, 0x00], // 'F'
    [0x3C, 0x66, 0x60, 0x6E, 0x66, 0x66, 0x3E, 0x00], // 'G'
    [0x66, 0x66, 0x66, 0x7E, 0x66, 0x66, 0x66, 0x00], // 'H'
    [0x3C, 0x18, 0x18, 0x18, 0x18, 0x18, 0x3C, 0x00], // 'I'
    [0x1E, 0x0C, 0x0C, 0x0C, 0x6C, 0x6C, 0x38, 0x00], // 'J'
    [0x66, 0x6C, 0x78, 0x70, 0x78, 0x6C, 0x66, 0x00], // 'K'
    [0x60, 0x60, 0x60, 0x60, 0x60, 0x60, 0x7E, 0x00], // 'L'
    [0x63, 0x77, 0x7F, 0x6B, 0x63, 0x63, 0x63, 0x00], // 'M'
    [0x66, 0x76, 0x7E, 0x7E, 0x6E, 0x66, 0x66, 0x00], // 'N'
    [0x3C, 0x66, 0x66, 0x66, 0x66, 0x66, 0x3C, 0x00], // 'O'
    [0x7C, 0x66, 0x66, 0x7C, 0x60, 0x60, 0x60, 0x00], // 'P'
    [0x3C, 0x66, 0x66, 0x66, 0x6A, 0x6C, 0x36, 0x00], // 'Q'
    [0x7C, 0x66, 0x66, 0x7C, 0x6C, 0x66, 0x66, 0x00], // 'R'
    [0x3C, 0x66, 0x60, 0x3C, 0x06, 0x66, 0x3C, 0x00], // 'S'
    [0x7E, 0x18, 0x18, 0x18, 0x18, 0x18, 0x18, 0x00], // 'T'
    [0x66, 0x66, 0x66, 0x66, 0x66, 0x66, 0x3C, 0x00], // 'U'
    [0x66, 0x66, 0x66, 0x66, 0x66, 0x3C, 0x18, 0x00], // 'V'
    [0x63, 0x63, 0x63, 0x6B, 0x7F, 0x77, 0x63, 0x00], // 'W'
    [0x66, 0x66, 0x3C, 0x18, 0x3C, 0x66, 0x66, 0x00], // 'X'
    [0x66, 0x66, 0x66, 0x3C, 0x18, 0x18, 0x18, 0x00], // 'Y'
    [0x7E, 0x06, 0x0C, 0x18, 0x30, 0x60, 0x7E, 0x00], // 'Z'
    [0x3C, 0x30, 0x30, 0x30, 0x30, 0x30, 0x3C, 0x00], // '['
    [0x40, 0x60, 0x30, 0x18, 0x0C, 0x06, 0x03, 0x00], // '\\'
    [0x3C, 0x0C, 0x0C, 0x0C, 0x0C, 0x0C, 0x3C, 0x00], // ']'
    [0x18, 0x3C, 0x66, 0x00, 0x00, 0x00, 0x00, 0x00], // '^'
    [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x7F, 0x00], // '_'
    [0x30, 0x18, 0x0C, 0x00, 0x00, 0x00, 0x00, 0x00], // '`'
    [0x00, 0x00, 0x3C, 0x06, 0x3E, 0x66, 0x3E, 0x00], // 'a'
    [0x60, 0x60, 0x7C, 0x66, 0x66, 0x66, 0x7C, 0x00], // 'b'
    [0x00, 0x00, 0x3C, 0x66, 0x60, 0x66, 0x3C, 0x00], // 'c'
    [0x06, 0x06, 0x3E, 0x66, 0x66, 0x66, 0x3E, 0x00], // 'd'
    [0x00, 0x00, 0x3C, 0x66, 0x7E, 0x60, 0x3C, 0x00], // 'e'
    [0x1C, 0x30, 0x7C, 0x30, 0x30, 0x30, 0x30, 0x00], // 'f'
    [0x00, 0x00, 0x3E, 0x66, 0x66, 0x3E, 0x06, 0x3C], // 'g'
    [0x60, 0x60, 0x7C, 0x66, 0x66, 0x66, 0x66, 0x00], // 'h'
    [0x18, 0x00, 0x38, 0x18, 0x18, 0x18, 0x3C, 0x00], // 'i'
    [0x0C, 0x00, 0x1C, 0x0C, 0x0C, 0x6C, 0x6C, 0x38], // 'j'
    [0x60, 0x60, 0x66, 0x6C, 0x78, 0x6C, 0x66, 0x00], // 'k'
    [0x38, 0x18, 0x18, 0x18, 0x18, 0x18, 0x3C, 0x00], // 'l'
    [0x00, 0x00, 0x76, 0x7F, 0x6B, 0x63, 0x63, 0x00], // 'm'
    [0x00, 0x00, 0x7C, 0x66, 0x66, 0x66, 0x66, 0x00], // 'n'
    [0x00, 0x00, 0x3C, 0x66, 0x66, 0x66, 0x3C, 0x00], // 'o'
    [0x00, 0x00, 0x7C, 0x66, 0x66, 0x7C, 0x60, 0x60], // 'p'
    [0x00, 0x00, 0x3E, 0x66, 0x66, 0x3E, 0x06, 0x06], // 'q'
    [0x00, 0x00, 0x7C, 0x66, 0x60, 0x60, 0x60, 0x00], // 'r'
    [0x00, 0x00, 0x3E, 0x60, 0x3C, 0x06, 0x7C, 0x00], // 's'
    [0x30, 0x30, 0x7C, 0x30, 0x30, 0x30, 0x1C, 0x00], // 't'
    [0x00, 0x00, 0x66, 0x66, 0x66, 0x66, 0x3E, 0x00], // 'u'
    [0x00, 0x00, 0x66, 0x66, 0x66, 0x3C, 0x18, 0x00], // 'v'
    [0x00, 0x00, 0x63, 0x63, 0x6B, 0x7F, 0x36, 0x00], // 'w'
    [0x00, 0x00, 0x66, 0x3C, 0x18, 0x3C, 0x66, 0x00], // 'x'
    [0x00, 0x00, 0x66, 0x66, 0x66, 0x3E, 0x06, 0x3C], // 'y'
    [0x00, 0x00, 0x7E, 0x0C, 0x18, 0x30, 0x7E, 0x00], // 'z'
    [0x0E, 0x18, 0x18, 0x70, 0x18, 0x18, 0x0E, 0x00], // '{'
    [0x18, 0x18, 0x18, 0x00, 0x18, 0x18, 0x18, 0x00], // '|'
    [0x70, 0x18, 0x18, 0x0E, 0x18, 0x18, 0x70, 0x00], // '}'
    [0x76, 0xDC, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00], // '~'
];

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sign_atlas_caches_and_rasterizes_board_and_cards() {
        let mut atlas = SignAtlas::new();
        let board = vec!["GAME TABLE: NOT IMPLEMENTED".to_string()];
        let cards = vec![SignCardSpec {
            text: "[GLB MODEL: NOT IMPLEMENTED]".into(),
            amber: true,
        }];
        let first = atlas.rebuild_if_dirty(&board, &cards);
        assert!(first.is_some());
        let px = first.unwrap();
        assert_eq!(px.len(), ATLAS_BYTES);
        // Header bar is amber (alpha=255)
        assert_eq!(px[3], 255);
        // Second call with identical inputs returns None (no GPU re-upload)
        assert!(atlas.rebuild_if_dirty(&board, &cards).is_none());
        // Different card content triggers re-rasterization
        let cards2 = vec![SignCardSpec {
            text: "Hello".into(),
            amber: false,
        }];
        assert!(atlas.rebuild_if_dirty(&board, &cards2).is_some());
    }

    #[test]
    fn wrap_lines_handles_long_words_and_limit() {
        let lines = vec!["supercalifragilisticexpialidocious rest".into()];
        let out = wrap_lines(&lines, 10, 3);
        assert_eq!(out.len(), 3);
        assert!(out.iter().all(|l| l.chars().count() <= 10));
    }
}
