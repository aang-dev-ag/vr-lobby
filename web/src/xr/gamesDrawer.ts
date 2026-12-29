/** The Custom games drawer of the wrist menu: a button for each game the agent saved, lit while its game is out. */

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** `rects`: where the buttons go, in order; the empty notice is centred on all of them. */
export function drawSavedGames(
  ctx: CanvasRenderingContext2D,
  games: ReadonlyArray<{ title: string; running: boolean }>,
  rects: readonly Rect[],
  hovered: string | null,
): void {
  if (games.length === 0) {
    const first = rects[0];
    const last = rects[rects.length - 1];
    ctx.textAlign = 'center';
    ctx.fillStyle = 'rgba(186, 212, 238, 0.85)';
    ctx.font = '30px "Segoe UI", system-ui, sans-serif';
    ctx.fillText('None yet: ask your agent to save a game', (first.x + last.x + last.w) / 2, (first.y + last.y + last.h) / 2, last.x + last.w - first.x);
    return;
  }
  games.forEach((game, i) => {
    const r = rects[i];
    const hot = hovered === `saved_game:${i}`;
    ctx.beginPath();
    ctx.roundRect(r.x, r.y, r.w, r.h, 18);
    ctx.fillStyle = hot ? '#24405c' : game.running ? '#14532d' : '#152438';
    ctx.fill();
    if (hot || game.running) {
      ctx.strokeStyle = hot ? '#ffffff' : '#34d399';
      ctx.lineWidth = hot ? 7 : 4;
      ctx.stroke();
    }
    ctx.textAlign = 'center';
    ctx.fillStyle = '#eaf3fc';
    ctx.font = '600 30px "Segoe UI", system-ui, sans-serif';
    ctx.fillText(game.title, r.x + r.w / 2, r.y + r.h / 2 - (game.running ? 16 : 0), r.w - 24);
    if (game.running) {
      ctx.fillStyle = '#86efac';
      ctx.font = '24px "Segoe UI", system-ui, sans-serif';
      ctx.fillText('running', r.x + r.w / 2, r.y + r.h / 2 + 22);
    }
  });
}
