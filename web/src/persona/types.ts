/** Personas as every part of the page takes them. What they are made of is described in messages.ts. */
import type { Entry, Offers, Persona, Tombstone } from './messages.ts';

export const MAX_PERSONAS = 24;
export const isDeleted = (e: Entry): e is Tombstone => 'deleted' in e;

/** Strip protocol-2-only fields so a v1 peer sees the exact v1 shape and digest. */
export function downgradePersonaV1(p: Persona): Persona {
  const { effort: _effort, ...agent } = p.agent;
  const { color: _color, ...rest } = p;
  return { ...rest, agent };
}

/** Strip protocol-2-only `efforts` from agent offers for v1 peers. */
export function downgradeOffersV1(o: Offers): Offers {
  return {
    ...o,
    agents: o.agents.map(({ efforts: _efforts, ...agent }) => agent),
  };
}
