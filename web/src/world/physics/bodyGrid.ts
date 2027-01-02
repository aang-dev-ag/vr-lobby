/**
 * Which bodies are near another one, for the simple solver: in a room of thousands, comparing every moving body
 * with every other would take longer than the frame. Seen from above the room is squares of a metre, and a body is
 * in the one its centre is over. Bodies too wide for that are few, and are always looked at.
 */

/** What the grid reads of a body, and what it keeps there. */
export interface GridBody {
  px: number;
  pz: number;
  radius: number;
  /** The square it is in; -1 while it is in none. */
  cell: number;
  /** Where in the square's list. */
  slot: number;
  /** Its place among all bodies, in which `near` gives them. */
  order: number;
}

const CELL_M = 1;
/** A wider one (its radius) is in no square but in the list of wide ones. */
const WIDE_M = 1;
const SIDE = 128;
const WIDE = SIDE * SIDE;
/** With fewer bodies than this, looking at all of them is quicker than finding those near. */
const WORTH_IT = 48;

const along = (v: number): number => Math.max(0, Math.min(SIDE - 1, Math.floor(v / CELL_M) + SIDE / 2));
const byOrder = (a: GridBody, b: GridBody): number => a.order - b.order;

export class BodyGrid<B extends GridBody> {
  private readonly cells: Array<B[] | undefined> = [];
  private readonly found: B[] = [];

  /** Puts it into the square it is over now. */
  place(body: B): void {
    const cell = body.radius > WIDE_M ? WIDE : along(body.px) * SIDE + along(body.pz);
    if (cell === body.cell) return;
    this.remove(body);
    const list = (this.cells[cell] ??= []);
    body.cell = cell;
    body.slot = list.length;
    list.push(body);
  }

  remove(body: B): void {
    if (body.cell < 0) return;
    const list = this.cells[body.cell]!;
    const last = list.pop()!;
    if (last !== body) {
      list[body.slot] = last;
      last.slot = body.slot;
    }
    body.cell = -1;
  }

  clear(): void {
    this.cells.length = 0;
  }

  /**
   * Every one of `all` whose sphere comes within `reach` of the centre of `body`, and some that do not, in the order of `all`.
   * The result is used again by the next call.
   */
  near(all: readonly B[], body: B, reach: number): readonly B[] {
    const r = reach + WIDE_M;
    const [x0, x1, z0, z1] = [along(body.px - r), along(body.px + r), along(body.pz - r), along(body.pz + r)];
    if (all.length < WORTH_IT || (x1 - x0 + 1) * (z1 - z0 + 1) > all.length) return all;
    const { cells, found } = this;
    found.length = 0;
    for (let x = x0; x <= x1; x++) {
      for (let z = z0; z <= z1; z++) this.take(cells[x * SIDE + z]);
    }
    this.take(cells[WIDE]);
    return found.sort(byOrder);
  }

  private take(list: B[] | undefined): void {
    if (list) for (const body of list) this.found.push(body);
  }
}
