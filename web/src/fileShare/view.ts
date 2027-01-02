/** What the Share files window shows, built from the components of `src/ui/`. Pure: the sharing is behind the actions. */
import { Card, Label, Progress, Row, Text, Window, type ButtonStyle, type UiContent, type UiElement } from '../ui/elements.ts';
import type { ShareView } from './host.ts';

export interface FileShareModel {
  note: string;
  /** The friend's name; '' before one was here. */
  friend: string;
  /** The friend's page is there and takes files. */
  reachable: boolean;
  /** The friend is there, whether or not their page takes files. */
  connected: boolean;
  inVR: boolean;
  /** Newest first. `question`: what the player is to answer. */
  shares: Array<ShareView & { question: string }>;
}

export interface FileShareActions {
  choose: () => void;
  accept: (id: string) => void;
  decline: (id: string) => void;
  takeBack: (id: string) => void;
  forget: (id: string) => void;
  save: (id: string) => void;
}

/** Names of files on a card; the rest are a number. */
const MAX_NAMES = 4;

const button = (label: string, key: string, press: () => void, style: ButtonStyle = 'normal'): UiElement => ({ type: 'Button', label, style, key, press });

export function sizeText(bytes: number): string {
  if (bytes < 1000) return `${bytes} bytes`;
  if (bytes < 999_500) return `${Math.round(bytes / 1000)} KB`;
  return `${(bytes / 1e6).toFixed(bytes < 9_950_000 ? 1 : 0)} MB`;
}

const whatIsIn = ({ files, total }: ShareView): string => (files.length === 1 ? sizeText(total) : `${files.length} files, ${sizeText(total)}`);

function progress(share: ShareView, going: string, waiting: string | null): UiElement {
  const part = share.total === 0 ? 1 : share.received / share.total;
  return Progress(part, waiting ?? `${going} ${sizeText(share.received)} of ${sizeText(share.total)}`, waiting ? 'warn' : 'accent');
}

function incoming(share: FileShareModel['shares'][number], model: FileShareModel, actions: FileShareActions): UiElement[] {
  const { id } = share;
  switch (share.state) {
    case 'offered':
      return [Text(share.question, 'warn'), Row([button('Download', `accept:${id}`, () => actions.accept(id), 'primary'), button('No thanks', `decline:${id}`, () => actions.decline(id))])];
    case 'downloading':
      return [progress(share, 'Downloading:', model.reachable ? null : `Goes on when ${model.friend} is back: ${sizeText(share.received)} of ${sizeText(share.total)} here`), Row([button('Stop', `decline:${id}`, () => actions.decline(id))])];
    case 'failed':
      return [Text(`Not downloaded: ${share.problem}`, 'bad'), Row([button('Try again', `accept:${id}`, () => actions.accept(id), 'primary'), button('Forget it', `decline:${id}`, () => actions.decline(id))])];
    default:
      return share.kind === 'file'
        ? [Text('It is here, and was saved to your downloads.', 'good'), Row([button('Save again', `save:${id}`, () => actions.save(id)), button('Remove from list', `forget:${id}`, () => actions.forget(id))])]
        : [Text('It is here.', 'good'), Row([button('Remove from list', `forget:${id}`, () => actions.forget(id))])];
  }
}

function outgoing(share: ShareView, model: FileShareModel, actions: FileShareActions): UiElement[] {
  const { id } = share;
  const friend = model.friend || 'Your friend';
  const takeBack = (label: string): UiElement => Row([button(label, `back:${id}`, () => actions.takeBack(id))]);
  switch (share.state) {
    case 'offered':
      return [Text(model.reachable ? `${friend} is asked whether they want it.` : `${friend} is asked when they are here.`), takeBack('Take it back')];
    case 'downloading':
      return [progress(share, 'Sending:', model.reachable ? null : `Goes on when ${friend} is back`), takeBack('Stop')];
    case 'failed':
      return [Text(`${friend} could not get it: ${share.problem}. They can try again.`, 'bad'), takeBack('Take it back')];
    case 'declined':
      return [Text(`${friend} did not want it.`), takeBack('Remove from list')];
    default:
      return [Text(`${friend} has it.`, 'good'), takeBack('Remove from list')];
  }
}

function card(share: FileShareModel['shares'][number], model: FileShareModel, actions: FileShareActions): UiElement {
  const mine = share.direction === 'out';
  const names = share.files.length === 1 && share.files[0]!.path === share.name ? [] : share.files.slice(0, MAX_NAMES).map(({ path }) => path);
  const more = share.files.length - names.length;
  return Card(share.name, [
    Label(`${mine ? 'From you' : `From ${model.friend || 'your friend'}`}: ${whatIsIn(share)}`),
    ...(share.about ? [Text(share.about)] : []),
    ...(names.length > 0 ? [Label(`${names.join(', ')}${more > 0 ? `, and ${more} more` : ''}`)] : []),
    ...(mine ? outgoing(share, model, actions) : incoming(share, model, actions)),
  ]);
}

export function fileShareContent(model: FileShareModel, actions: FileShareActions): UiContent {
  const choose = [
    Row([button('Choose files…', 'choose', actions.choose, 'primary')]),
    Label(model.inVR ? 'The list of your files opens on your computer\'s screen.' : 'Or drop them anywhere on this page.'),
  ];
  const cards = (shares: FileShareModel['shares']): UiElement[] => shares.map((share) => card(share, model, actions));
  const asked = model.shares.filter(({ question }) => question !== '');
  const rest = [
    ...cards(model.shares.filter(({ question }) => question === '')),
    ...(model.connected && !model.reachable ? [Text(`${model.friend || 'Your friend'}'s page is from before files could be shared: it has to be reloaded.`, 'warn')] : []),
  ];
  const note = model.note ? [Text(model.note)] : [];
  // What waits for an answer stands at the top, in place of the button.
  if (asked.length > 0) return Window('Share files', [...cards(asked), ...rest, ...choose, ...note]);
  const empty = model.shares.length === 0 ? [Text('Choose files, and your friend is asked whether they want to download them. They go straight from your browser to theirs.')] : [];
  return { ...Window('Share files', [...empty, ...rest]), header: [...choose, ...note] };
}
