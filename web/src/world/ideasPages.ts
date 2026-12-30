/** Cuts a document into pages a window can show (`Markdown` takes 12,000 characters and 600 lines). */

const MAX_CHARS = 8000;
const MAX_LINES = 250;

/** Each page as long as fits, and begun at a heading where one is near its end. */
export function splitPages(text: string): string[] {
  const pages: string[] = [];
  let page: string[] = [];
  let chars = 0;
  /** Where on the page the last heading past its half is. */
  let heading = 0;
  // A line longer than a page is cut, so that none of it is lost.
  const lines = text.split('\n').flatMap((line) => (line.length > MAX_CHARS ? line.match(new RegExp(`.{1,${MAX_CHARS}}`, 'g'))! : [line]));
  for (const line of lines) {
    if (page.length > 0 && (chars + line.length > MAX_CHARS || page.length >= MAX_LINES)) {
      const rest = heading > 0 ? page.splice(heading) : [];
      pages.push(page.join('\n'));
      page = rest;
      chars = page.reduce((sum, l) => sum + l.length + 1, 0);
      heading = 0;
    }
    if (/^#{1,4}\s/.test(line) && chars > MAX_CHARS / 2) heading = page.length;
    page.push(line);
    chars += line.length + 1;
  }
  pages.push(page.join('\n'));
  return pages;
}
