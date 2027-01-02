/**
 * What can be set of each service: sharing, this player's default, and what it may do unasked
 * (services/catalog.ts). Setup lists the services and shows these on the page of their service; agents find
 * them by key. Every label names its service, so that it says what it is among what a search found.
 */
import type { AgentLink } from '../../agents/agentLink.ts';
import type { Service } from '../../services/catalog.ts';
import { services as store } from '../../services/store.ts';
import type { Setting } from '../registry.ts';

/** The model or voice new personas get, on the page of the service that is the default. */
function startsWith({ kind, side, id, ref, name }: Service): Setting[] {
  if (kind !== 'agent' && kind !== 'tts') return [];
  const chosen = store.choices.defaults[kind];
  const offers = side === 'mine' ? store.mine : (store.friend?.offers ?? null);
  const names = kind === 'agent' ? offers?.agents.find((a) => a.id === id)?.models : offers?.voices.find((v) => v.id === id)?.voices;
  if (chosen?.side !== side || chosen.id !== id || !names?.length) return [];
  const field = kind === 'agent' ? 'model' : 'voice';
  return [{
    key: `services.${ref}.${field}`,
    section: 'setup',
    service: ref,
    group: 'Default',
    label: kind === 'agent' ? `Model for new personas on ${name}` : `Voice for new personas from ${name}`,
    keywords: 'default service',
    kind: 'choice',
    options: () => [{ value: '', name: 'Its usual one' }, ...names.slice(0, 11).map((n) => ({ value: n, name: n }))],
    get: () => chosen[field] ?? '',
    set: (value) => {
      const { [field]: _before, ...rest } = chosen;
      store.setDefault(kind, value ? { ...rest, [field]: value } : rest);
    },
  }];
}

/** What a player may call each kind of service. */
const WORDS: Readonly<Record<Service['kind'], string>> = {
  stt: 'speech to text dictation transcription listening',
  tts: 'voice voices text to speech speaking',
  agent: 'agent program thinking',
  tool: 'tool tools mcp',
};

export function serviceSettings(list: readonly Service[], link: () => AgentLink): Setting[] {
  const friend = store.friend?.name ?? 'Your friend';
  const write = (key: string, value: string): void => void link().setBridgeSetting(key, value);
  return list.flatMap((service): Setting[] => {
    const { kind, side, id, ref, source, name } = service;
    const at = (field: string, group: string, label: string, keywords: string, help?: string) => ({
      key: `services.${ref}.${field}`,
      section: 'setup' as const,
      service: ref,
      group,
      label,
      keywords: `service ${WORDS[kind]} ${keywords}`,
      ...(help ? { help } : {}),
    });
    const mine = side === 'mine';
    const all: Setting[] = [];
    if (mine) {
      all.push({
        ...at('share', 'Sharing', `Share ${name} with ${friend}`, 'friend lend let use stop AI', service.shared ? `${friend} can use it while your lobby is open` : 'Only you can use it'),
        kind: 'action',
        button: () => (store.isShared(kind, id) ? 'Stop sharing' : 'Share'),
        run: () => {
          const on = !store.isShared(kind, id);
          // What is shared has to be among what the page offers.
          if (on && source?.offered) write(source.offered, 'on');
          if (!on) store.setUnasked('friend', kind, id, false);
          store.share(kind, id, on);
        },
      });
    }
    if (kind !== 'tool') {
      const help = kind === 'stt' ? 'What your dictation goes through' : 'Already picked when you make a persona';
      all.push({
        ...at('default', 'Default', `Use ${name} by default`, 'in use choose pick switch which provider', !mine && kind === 'stt' ? `Your voice is then sent to ${friend}’s computer` : help),
        kind: 'toggle',
        get: () => service.isDefault,
        set: (on) => {
          store.setDefault(kind, on ? { side, id } : null);
          if (on && mine && source) write(kind, source.value);
        },
        ...(!mine && kind === 'stt' ? { confirm: () => `What you say is then sent to ${friend}’s computer` } : {}),
      });
    }
    all.push(...startsWith(service));
    if (mine && (kind === 'agent' || kind === 'tool')) {
      const unasked = (who: 'mine' | 'friend', label: string, help: string, why: string): Setting => ({
        ...at(`runs_${who}`, 'Ask first', label, 'ask first permissions permission allowed allow auto approve trust friend routine decides', help),
        kind: 'toggle',
        get: () => store.runsUnasked(who, kind, id),
        set: (on) => store.setUnasked(who, kind, id, on),
        confirm: (to) => (to === 'on' ? why : null),
      });
      // An agent goes into its own `auto` mode, where it has one; a tool that is lent simply runs.
      const itself = 'It then decides routine things itself, using its own safety check, and asks you only about the rest. An agent without such a mode keeps asking you';
      if (kind === 'agent') all.push(unasked('mine', `${name} acts unasked: your requests`, 'Its own auto mode: it asks you about the rest', itself));
      if (service.shared && kind === 'agent') {
        all.push(unasked('friend', `${name} acts unasked: ${friend}’s requests`, `Lets ${friend} act on your computer through it`, `${friend} can then act on your computer through it. ${itself}`));
      } else if (service.shared) {
        all.push(unasked('friend', `${name} acts unasked: ${friend}’s requests`, `Lets ${friend} act on your computer through it`, `${friend} can then act on your computer unasked`));
      }
    }
    if (mine) {
      all.push({
        ...at('name', 'Name', `Name of ${name}`, 'rename call', 'What both of you see'),
        kind: 'text',
        max: 40,
        get: () => service.name,
        set: (value) => store.rename(kind, id, value),
      });
    }
    return all;
  });
}
