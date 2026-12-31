/** Network: the limits on what this page sends (net/limits.ts), for tuning a connection. */
import { NET_LIMITS, netLimit, resetNetLimits, setNetLimit, type NetLimit } from '../../net/limits.ts';
import type { Setting } from '../registry.ts';

export function networkSettings(): Setting[] {
  const at = (key: string, group: string, label: string, keywords: string, help: string) => ({ key: `network.${key}`, section: 'network' as const, group, label, keywords, help });
  const limit = (name: NetLimit, key: string, group: string, label: string, unit: string, keywords: string, help: string): Setting => {
    const { min, max, step } = NET_LIMITS[name];
    return { ...at(key, group, label, keywords, help), kind: 'number', min, max, step, unit, get: () => netLimit(name), set: (value) => setNetLimit(name, value) };
  };
  const LARGE = 'Large sends to your friend';
  return [
    limit('sendRate', 'send_rate', LARGE, 'Top speed of large sends', 'KiB/s', 'upload rate cap bandwidth throttle recording voice transcription delay slow their persona', 'What you say to their persona goes this way. Too high can stall your movement and voice for them'),
    limit('slowRate', 'slow_rate', LARGE, 'Lowest speed of large sends', 'KiB/s', 'minimum floor back off congestion weak connection', 'How far it slows down when the connection cannot keep up'),
    limit('sendQueue', 'send_queue', LARGE, 'Large send queue limit', 'KiB', 'buffer backlog waiting', 'More waiting than this holds the next piece back'),
    limit('sendStall', 'send_stall', LARGE, 'Give up a stuck send after', 's', 'timeout stall', 'When nothing of it moves for this long'),
    limit('sendTime', 'send_time', LARGE, 'Longest a large send may take', 's', 'timeout too slow', 'Raise it if long recordings are given up on a slow connection'),
    limit('assetQueue', 'asset_queue', 'Other traffic to your friend', 'World file queue limit', 'KiB', 'models pictures sounds assets transfer buffer download', 'More is faster for big files, and can delay movement and voice'),
    limit('stateQueue', 'state_queue', 'Other traffic to your friend', 'Moving things queue limit', 'KiB', 'world state positions physics objects lag buffer', 'Positions of things are skipped while more than this waits'),
    limit('screenRate', 'screen_rate', 'Other traffic to your friend', 'Top bitrate of sent video', 'Mbit/s', 'video bandwidth cap', 'The most each of your pictures may use. Lower picture qualities keep their own lower limit'),
    { ...at('reset', 'Start over', 'Reset network limits', 'defaults restore undo original', 'Back to the values the page comes with'), kind: 'action', button: () => 'Reset', run: resetNetLimits },
  ];
}
