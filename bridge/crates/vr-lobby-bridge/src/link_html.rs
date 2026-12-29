//! Converts untrusted HTML into bounded reader-friendly Markdown without external crates.

use url::Url;
use vr_lobby_agent_ui::{sanitize_text, utf16_len};

use crate::text::clip;

/// Result of extracting readable Markdown and a title from an HTML document.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ExtractedHtml {
    pub title: Option<String>,
    pub markdown: String,
    pub truncated: bool,
}

const MAX_TITLE_CHARS: usize = 120;
const MIN_PRIMARY_CHARS: usize = 80;
const MAX_INPUT_BYTES: usize = 1024 * 1024;

#[derive(Clone)]
struct ListState {
    ordered: bool,
    next: usize,
}

struct Sink {
    buf: String,
    at_line_start: bool,
    pending_space: bool,
    pre_depth: usize,
    blockquote_depth: usize,
}

impl Sink {
    fn new() -> Self {
        Self {
            buf: String::new(),
            at_line_start: true,
            pending_space: false,
            pre_depth: 0,
            blockquote_depth: 0,
        }
    }

    fn ensure_newline(&mut self) {
        self.pending_space = false;
        if !self.buf.is_empty() && !self.buf.ends_with('\n') {
            self.buf.push('\n');
        }
        self.at_line_start = true;
    }

    fn ensure_blank_line(&mut self) {
        self.pending_space = false;
        if self.buf.is_empty() {
            self.at_line_start = true;
            return;
        }
        if self.buf.ends_with("\n\n") {
            self.at_line_start = true;
            return;
        }
        if self.buf.ends_with('\n') {
            self.buf.push('\n');
        } else {
            self.buf.push_str("\n\n");
        }
        self.at_line_start = true;
    }

    fn start_line_prefix(&mut self) {
        if self.at_line_start && self.blockquote_depth > 0 {
            for _ in 0..self.blockquote_depth {
                self.buf.push_str("> ");
            }
        }
        self.at_line_start = false;
    }

    fn push_raw(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.buf.push_str(text);
        self.at_line_start = text.ends_with('\n');
    }

    fn push_text(&mut self, raw: &str) {
        let decoded = decode_entities(raw);
        if self.pre_depth > 0 {
            self.buf.push_str(&decoded);
            self.at_line_start = decoded.ends_with('\n');
            return;
        }
        for ch in decoded.chars() {
            if ch.is_whitespace() {
                if !self.at_line_start && !self.buf.is_empty() {
                    self.pending_space = true;
                }
            } else {
                if self.pending_space {
                    self.buf.push(' ');
                    self.pending_space = false;
                }
                self.start_line_prefix();
                self.buf.push(ch);
            }
        }
    }

    fn push_marker(&mut self, marker: &str) {
        if self.pending_space {
            self.buf.push(' ');
            self.pending_space = false;
        }
        self.start_line_prefix();
        self.buf.push_str(marker);
    }
}

struct Parser<'a> {
    base_url: &'a Url,
    full: Sink,
    primary: Sink,
    primary_depth: usize,
    skip_depth: usize,
    skip_tag: String,
    in_title: bool,
    title_buf: String,
    title: Option<String>,
    lists: Vec<ListState>,
    links: Vec<Option<String>>,
    link_label_depth: usize,
    link_label: String,
    pre_buf: String,
    in_pre: bool,
    row_has_cell: bool,
}

impl<'a> Parser<'a> {
    fn new(base_url: &'a Url) -> Self {
        Self {
            base_url,
            full: Sink::new(),
            primary: Sink::new(),
            primary_depth: 0,
            skip_depth: 0,
            skip_tag: String::new(),
            in_title: false,
            title_buf: String::new(),
            title: None,
            lists: Vec::new(),
            links: Vec::new(),
            link_label_depth: 0,
            link_label: String::new(),
            pre_buf: String::new(),
            in_pre: false,
            row_has_cell: false,
        }
    }

    fn each_sink(&mut self, mut f: impl FnMut(&mut Sink)) {
        f(&mut self.full);
        if self.primary_depth > 0 {
            f(&mut self.primary);
        }
    }

    fn on_text(&mut self, text: &str) {
        if self.in_title {
            self.title_buf.push_str(text);
            return;
        }
        if self.skip_depth > 0 {
            return;
        }
        if self.in_pre {
            self.pre_buf.push_str(&decode_entities(text));
            return;
        }
        if self.link_label_depth > 0 {
            self.link_label.push_str(text);
            return;
        }
        self.each_sink(|s| s.push_text(text));
    }

    fn flush_link(&mut self) {
        let Some(target) = self.links.pop() else {
            return;
        };
        if self.link_label_depth > 0 {
            self.link_label_depth -= 1;
        }
        if self.link_label_depth > 0 {
            return;
        }
        let raw_label = std::mem::take(&mut self.link_label);
        let label = collapse_ws(&decode_entities(&raw_label));
        if label.is_empty() {
            return;
        }
        if let Some(url) = target {
            let escaped = label.replace(']', "\\]");
            let safe_url = url.replace('(', "%28").replace(')', "%29");
            let formatted = format!("[{escaped}]({safe_url})");
            self.each_sink(|s| s.push_marker(&formatted));
        } else {
            self.each_sink(|s| s.push_text(&label));
        }
    }

    fn on_open(&mut self, tag: &str, attrs: &str, self_closing: bool) {
        if tag == "title"
            && !self_closing
            && self.title.is_none()
            && (self.skip_depth == 0 || self.skip_tag == "head")
        {
            self.in_title = true;
            self.title_buf.clear();
            return;
        }
        if tag == "body" && self.skip_depth > 0 && self.skip_tag == "head" {
            self.in_title = false;
            self.skip_depth = 0;
            self.skip_tag.clear();
            return;
        }
        if self.skip_depth > 0 {
            if tag == self.skip_tag && !self_closing {
                self.skip_depth += 1;
            }
            return;
        }
        if is_dropped_tag(tag) {
            if !self_closing {
                self.skip_depth = 1;
                self.skip_tag = tag.to_owned();
            }
            return;
        }
        if matches!(tag, "main" | "article") {
            self.each_sink(Sink::ensure_blank_line);
            if !self_closing {
                self.primary_depth += 1;
            }
            return;
        }
        if self.in_pre && !matches!(tag, "br") {
            return;
        }
        match tag {
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" => {
                let level = tag[1..].parse::<usize>().unwrap_or(4).min(4);
                let prefix = "#".repeat(level) + " ";
                self.each_sink(|s| {
                    s.ensure_blank_line();
                    s.push_marker(&prefix);
                });
            }
            "p" | "div" | "section" | "header" | "footer" | "aside" | "nav" | "figure"
            | "figcaption" => self.each_sink(Sink::ensure_blank_line),
            "br" => {
                if self.in_pre {
                    self.pre_buf.push('\n');
                } else {
                    self.each_sink(Sink::ensure_newline);
                }
            }
            "hr" => self.each_sink(|s| {
                s.ensure_blank_line();
                s.push_raw("---\n\n");
            }),
            "strong" | "b" => self.each_sink(|s| s.push_marker("**")),
            "em" | "i" => self.each_sink(|s| s.push_marker("*")),
            "del" | "s" => self.each_sink(|s| s.push_marker("~~")),
            "code" => self.each_sink(|s| s.push_marker("`")),
            "pre" if !self_closing => {
                self.in_pre = true;
                self.pre_buf.clear();
            }
            "blockquote" if !self_closing => self.each_sink(|s| {
                s.ensure_blank_line();
                s.blockquote_depth += 1;
            }),
            "ul" if !self_closing => {
                self.each_sink(Sink::ensure_newline);
                self.lists.push(ListState {
                    ordered: false,
                    next: 1,
                });
            }
            "ol" if !self_closing => {
                self.each_sink(Sink::ensure_newline);
                self.lists.push(ListState {
                    ordered: true,
                    next: 1,
                });
            }
            "li" => {
                let indent = "  ".repeat(self.lists.len().saturating_sub(1));
                let marker = match self.lists.last_mut() {
                    Some(list) if list.ordered => {
                        let n = list.next;
                        list.next += 1;
                        format!("{indent}{n}. ")
                    }
                    _ => format!("{indent}- "),
                };
                self.each_sink(|s| {
                    s.ensure_newline();
                    s.push_marker(&marker);
                });
            }
            "tr" => {
                self.row_has_cell = false;
                self.each_sink(Sink::ensure_newline);
            }
            "td" | "th" => {
                if self.row_has_cell {
                    self.each_sink(|s| s.push_marker(" | "));
                }
                self.row_has_cell = true;
            }
            "a" if !self_closing => {
                let href = attr_value(attrs, "href").and_then(|h| resolve_http(self.base_url, &h));
                self.links.push(href);
                self.link_label_depth += 1;
            }
            "img" => {
                if let Some(alt) = attr_value(attrs, "alt") {
                    let alt = collapse_ws(&decode_entities(&alt));
                    if !alt.is_empty() {
                        let text = format!("[image: {alt}]");
                        if self.link_label_depth > 0 {
                            self.link_label.push_str(&text);
                        } else {
                            self.each_sink(|s| s.push_marker(&text));
                        }
                    }
                }
            }
            _ => {}
        }
    }

    fn on_close(&mut self, tag: &str) {
        if self.in_title && matches!(tag, "title" | "head") {
            self.in_title = false;
            let cleaned = sanitize_text(&collapse_ws(&decode_entities(&self.title_buf)), false);
            if !cleaned.is_empty() {
                self.title = Some(clip(&cleaned, MAX_TITLE_CHARS));
            }
            if tag == "title" {
                return;
            }
        }
        if self.skip_depth > 0 {
            if tag == self.skip_tag {
                self.skip_depth -= 1;
            }
            return;
        }
        if self.in_pre {
            if tag == "pre" {
                self.in_pre = false;
                let code = self.pre_buf.trim_matches('\n').to_owned();
                self.pre_buf.clear();
                let fence = if code.contains("```") { "````" } else { "```" };
                let block = format!("{fence}\n{code}\n{fence}\n\n");
                self.each_sink(|s| {
                    s.ensure_blank_line();
                    s.pre_depth += 1;
                    s.push_raw(&block);
                    s.pre_depth -= 1;
                });
            }
            return;
        }
        match tag {
            "main" | "article" => {
                self.primary_depth = self.primary_depth.saturating_sub(1);
                self.each_sink(Sink::ensure_blank_line);
            }
            "h1" | "h2" | "h3" | "h4" | "h5" | "h6" | "p" | "div" | "section" | "header"
            | "footer" | "aside" | "nav" | "figure" | "figcaption" => {
                self.each_sink(Sink::ensure_blank_line);
            }
            "strong" | "b" => self.each_sink(|s| s.push_marker("**")),
            "em" | "i" => self.each_sink(|s| s.push_marker("*")),
            "del" | "s" => self.each_sink(|s| s.push_marker("~~")),
            "code" => self.each_sink(|s| s.push_marker("`")),
            "blockquote" => self.each_sink(|s| {
                s.ensure_blank_line();
                s.blockquote_depth = s.blockquote_depth.saturating_sub(1);
            }),
            "ul" | "ol" => {
                self.lists.pop();
                self.each_sink(Sink::ensure_blank_line);
            }
            "li" | "tr" => self.each_sink(Sink::ensure_newline),
            "a" => self.flush_link(),
            _ => {}
        }
    }
}

fn is_dropped_tag(tag: &str) -> bool {
    matches!(
        tag,
        "script"
            | "style"
            | "noscript"
            | "template"
            | "svg"
            | "iframe"
            | "object"
            | "embed"
            | "head"
    )
}

fn is_raw_text_tag(tag: &str) -> bool {
    matches!(tag, "script" | "style" | "noscript" | "template")
}

fn resolve_http(base: &Url, raw: &str) -> Option<String> {
    let decoded = decode_entities(raw);
    let trimmed = decoded.trim();
    if trimmed.is_empty() || trimmed.starts_with('#') {
        return None;
    }
    let url = base.join(trimmed).ok()?;
    if matches!(url.scheme(), "http" | "https") && url.host_str().is_some() {
        Some(url.to_string())
    } else {
        None
    }
}

fn attr_value(attrs: &str, name: &str) -> Option<String> {
    let bytes = attrs.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let key_start = i;
        while i < bytes.len()
            && !bytes[i].is_ascii_whitespace()
            && bytes[i] != b'='
            && bytes[i] != b'/'
        {
            i += 1;
        }
        let key = &attrs[key_start..i];
        while i < bytes.len() && bytes[i].is_ascii_whitespace() {
            i += 1;
        }
        let mut value = None;
        if i < bytes.len() && bytes[i] == b'=' {
            i += 1;
            while i < bytes.len() && bytes[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < bytes.len() && (bytes[i] == b'"' || bytes[i] == b'\'') {
                let quote = bytes[i];
                i += 1;
                let start = i;
                while i < bytes.len() && bytes[i] != quote {
                    i += 1;
                }
                value = Some(attrs[start..i].to_owned());
                if i < bytes.len() {
                    i += 1;
                }
            } else {
                let start = i;
                while i < bytes.len() && !bytes[i].is_ascii_whitespace() {
                    i += 1;
                }
                value = Some(attrs[start..i].to_owned());
            }
        }
        if key.eq_ignore_ascii_case(name) {
            return value;
        }
    }
    None
}

fn find_tag_end(html: &str, from: usize) -> Option<usize> {
    let bytes = html.as_bytes();
    let mut i = from;
    let mut quote = 0u8;
    while i < bytes.len() {
        let b = bytes[i];
        if quote != 0 {
            if b == quote {
                quote = 0;
            }
        } else if b == b'"' || b == b'\'' {
            quote = b;
        } else if b == b'>' {
            return Some(i);
        }
        i += 1;
    }
    None
}

fn find_raw_close(html: &str, from: usize, tag: &str) -> Option<(usize, usize)> {
    let needle = format!("</{tag}");
    let lower = html[from..].to_ascii_lowercase();
    let mut search = 0;
    while let Some(rel) = lower[search..].find(&needle) {
        let at = search + rel;
        let after = at + needle.len();
        let next = lower.as_bytes().get(after).copied();
        if next.is_some_and(|b| b == b'>' || b.is_ascii_whitespace())
            && let Some(end_rel) = lower[after..].find('>')
        {
            return Some((from + at, from + after + end_rel + 1));
        }
        search = after;
    }
    None
}

/// Extracts readable Markdown and the page title from an HTML document, bounded to `max_chars`.
pub fn html_to_markdown(html: &str, base_url: &Url, max_chars: usize) -> ExtractedHtml {
    let limit = html.floor_char_boundary(html.len().min(MAX_INPUT_BYTES));
    let src = &html[..limit];
    let mut parser = Parser::new(base_url);
    let mut pos = 0;

    while pos < src.len() {
        let Some(rel_lt) = src[pos..].find('<') else {
            parser.on_text(&src[pos..]);
            break;
        };
        let lt = pos + rel_lt;
        if lt > pos {
            parser.on_text(&src[pos..lt]);
        }
        let rest = &src[lt..];
        if rest.starts_with("<!--") {
            pos = rest.find("-->").map_or(src.len(), |end| lt + end + 3);
            continue;
        }
        if rest.starts_with("<!") || rest.starts_with("<?") {
            pos = find_tag_end(src, lt + 2).map_or(src.len(), |end| end + 1);
            continue;
        }
        let Some(end) = find_tag_end(src, lt + 1) else {
            parser.on_text(rest);
            break;
        };
        let inner = src[lt + 1..end].trim();
        pos = end + 1;
        if inner.is_empty() {
            continue;
        }
        if let Some(closing) = inner.strip_prefix('/') {
            let tag = closing
                .split(|c: char| c.is_whitespace() || c == '/')
                .next()
                .unwrap_or("")
                .to_ascii_lowercase();
            if !tag.is_empty() {
                parser.on_close(&tag);
            }
            continue;
        }
        let self_closing = inner.ends_with('/');
        let inner = inner.strip_suffix('/').unwrap_or(inner).trim();
        let (tag_raw, attrs) = inner
            .split_once(|c: char| c.is_whitespace())
            .unwrap_or((inner, ""));
        let tag = tag_raw.to_ascii_lowercase();
        if tag.is_empty() || !tag.bytes().next().is_some_and(|b| b.is_ascii_alphabetic()) {
            continue;
        }
        if !self_closing
            && is_raw_text_tag(&tag)
            && (parser.skip_depth == 0 || parser.skip_tag == "head")
        {
            if let Some((_, after_close)) = find_raw_close(src, pos, &tag) {
                pos = after_close;
            } else {
                break;
            }
            continue;
        }
        parser.on_open(&tag, attrs, self_closing);
    }

    let chosen = if parser.primary.buf.trim().chars().count() >= MIN_PRIMARY_CHARS {
        &parser.primary.buf
    } else {
        &parser.full.buf
    };
    let normalized = collapse_blank_lines(&chosen.replace("\r\n", "\n").replace('\r', "\n"));
    let sanitized = sanitize_text(&normalized, true);
    let truncated = utf16_len(&sanitized) > max_chars;
    let markdown = if truncated {
        clip(&sanitized, max_chars)
    } else {
        sanitized
    };
    ExtractedHtml {
        title: parser.title,
        markdown,
        truncated,
    }
}

fn collapse_ws(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn collapse_blank_lines(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut blanks = 0usize;
    for line in text.lines() {
        let trimmed = line.trim_end();
        if trimmed.is_empty() {
            blanks += 1;
            if blanks == 1 && !out.is_empty() {
                out.push('\n');
            }
        } else {
            blanks = 0;
            out.push_str(trimmed);
            out.push('\n');
        }
    }
    out.trim().to_owned()
}

fn decode_entities(input: &str) -> String {
    if !input.contains('&') {
        return input.to_owned();
    }
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        let Some(semi) = after.find(';') else {
            out.push_str(&rest[amp..]);
            return out;
        };
        if semi > 12 {
            out.push('&');
            rest = after;
            continue;
        }
        let entity = &after[..semi];
        if let Some(decoded) = decode_entity(entity) {
            out.push_str(&decoded);
        } else {
            out.push('&');
            out.push_str(entity);
            out.push(';');
        }
        rest = &after[semi + 1..];
    }
    out.push_str(rest);
    out
}

fn decode_entity(entity: &str) -> Option<String> {
    if let Some(num) = entity.strip_prefix('#') {
        let code = if let Some(hex) = num.strip_prefix('x').or_else(|| num.strip_prefix('X')) {
            u32::from_str_radix(hex, 16).ok()?
        } else {
            num.parse::<u32>().ok()?
        };
        return char::from_u32(code).map(|c| c.to_string());
    }
    let s = match entity {
        "amp" => "&",
        "lt" => "<",
        "gt" => ">",
        "quot" => "\"",
        "apos" => "'",
        "nbsp" => " ",
        "mdash" => "—",
        "ndash" => "–",
        "hellip" => "…",
        "copy" => "©",
        "reg" => "®",
        "trade" => "™",
        "lsquo" => "‘",
        "rsquo" => "’",
        "ldquo" => "“",
        "rdquo" => "”",
        "larr" => "←",
        "rarr" => "→",
        "middot" => "·",
        "bull" => "•",
        _ => return None,
    };
    Some(s.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> Url {
        Url::parse("https://example.org/docs/guide/index.html").unwrap()
    }

    #[test]
    fn extracts_article_and_resolves_links_while_dropping_scripts() {
        let html = r#"<!doctype html>
<html>
  <head>
    <title>Test &amp; Demo</title>
    <style>.a { color: red; }</style>
    <script>console.log("<p>hidden</p>")</script>
  </head>
  <body>
    <nav><a href="/home">Home</a> | <a href="/about">About</a></nav>
    <article>
      <h1>Main Heading</h1>
      <p>Read the <strong>bold</strong> and <em>italic</em> <a href="../api.html">API docs</a> and visit <a href="javascript:alert(1)">bad</a>.</p>
      <p>This paragraph makes the article long enough to be preferred over the navigation header above.</p>
      <img src="pic.png" alt="Diagram">
      <ul><li>First</li><li>Second</li></ul>
      <blockquote><p>Quoted text</p></blockquote>
      <pre><code>fn main() {
    println!("hi");
}</code></pre>
    </article>
  </body>
</html>"#;
        let out = html_to_markdown(html, &base(), 12_000);
        assert_eq!(out.title.as_deref(), Some("Test & Demo"));
        assert!(!out.truncated);
        assert!(out.markdown.contains("# Main Heading"));
        assert!(out.markdown.contains("**bold**"));
        assert!(out.markdown.contains("*italic*"));
        assert!(
            out.markdown
                .contains("[API docs](https://example.org/docs/api.html)")
        );
        assert!(!out.markdown.contains("javascript:"));
        assert!(out.markdown.contains("bad"));
        assert!(!out.markdown.contains("/home"));
        assert!(!out.markdown.contains("hidden"));
        assert!(!out.markdown.contains("color: red"));
        assert!(out.markdown.contains("[image: Diagram]"));
        assert!(out.markdown.contains("- First"));
        assert!(out.markdown.contains("> Quoted text"));
        assert!(out.markdown.contains("```\nfn main() {"));
    }

    #[test]
    fn truncates_long_documents_and_handles_empty_spa() {
        let long = format!("<p>{}</p>", "hello world ".repeat(40));
        let cut = html_to_markdown(&long, &base(), 50);
        assert!(cut.truncated);
        assert!(utf16_len(&cut.markdown) <= 50);

        let spa = "<html><head><title>App</title></head><body><div id='root'></div><script>boot()</script></body></html>";
        let empty = html_to_markdown(spa, &base(), 12_000);
        assert_eq!(empty.title.as_deref(), Some("App"));
        assert!(empty.markdown.is_empty());
    }

    #[test]
    fn decodes_numeric_and_named_entities() {
        let html = "<p>a &amp; b &lt;c&gt; &#65; &#x42; &mdash; done&nbsp;now</p>";
        let out = html_to_markdown(html, &base(), 12_000);
        assert_eq!(out.markdown, "a & b <c> A B — done now");
    }

    #[test]
    fn ignores_svg_title_and_head_close_inside_script() {
        let html = r#"<html><head><script>var s = "</head><p>leaked</p>";</script><title>Page</title></head><body><svg><title>Icon</title></svg><p>Visible</p></body></html>"#;
        let out = html_to_markdown(html, &base(), 12_000);
        assert_eq!(out.title.as_deref(), Some("Page"));
        assert!(!out.markdown.contains("leaked"));
        assert!(!out.markdown.contains("Icon"));
        assert_eq!(out.markdown, "Visible");

        let svg_only = r#"<html><body><svg><title>Icon</title></svg><p>Body</p></body></html>"#;
        let out2 = html_to_markdown(svg_only, &base(), 12_000);
        assert_eq!(out2.title, None);
        assert_eq!(out2.markdown, "Body");
    }
}
