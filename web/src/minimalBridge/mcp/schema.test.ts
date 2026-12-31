import { describe, expect, it } from 'vitest';
import { CAPTURE_DEFAULT_WIDTH, CAPTURE_MAX_WIDTH, CAPTURE_MIN_WIDTH, CAPTURE_VIEWS } from '../../scene/captureTypes.ts';
import { MAX_REQUEST_CHARS as PAGE_REQUEST_CHARS, MAX_SAY_CHARS as PAGE_SAY_CHARS } from '../../world/agentLink.ts';
import { WORLD_ASSET_TYPES, WORLD_ID_PATTERN, WORLD_MAX_SCALE, WORLD_MIN_SCALE } from '../../world/types.ts';
import { MAX_REQUEST_CHARS, MAX_SAY_CHARS } from './limits.ts';
import { ROOM_TOOLS } from './tools.ts';
import { validate } from './validate.ts';

const schemaOf = (name: string): any => ROOM_TOOLS.find((t) => t.name === name)!.inputSchema;

describe('the tool schemas', () => {
  it('take their choices and limits from the page', () => {
    const screenshot = schemaOf('lobby_screenshot').properties;
    expect(screenshot.view.enum).toEqual([...CAPTURE_VIEWS]);
    expect(screenshot.width).toMatchObject({ minimum: CAPTURE_MIN_WIDTH, maximum: CAPTURE_MAX_WIDTH, default: CAPTURE_DEFAULT_WIDTH });
    const spawn = schemaOf('world_spawn').properties;
    expect(spawn.scale).toMatchObject({ minimum: WORLD_MIN_SCALE, maximum: WORLD_MAX_SCALE });
    expect(spawn.id.pattern).toBe(WORLD_ID_PATTERN.source);
    expect(spawn.shape.properties.kind.enum).toEqual(['box', 'sphere', 'cylinder', 'capsule', 'cone', 'torus']);
    expect(schemaOf('world_upload_asset').properties.mime.enum).toEqual(Object.keys(WORLD_ASSET_TYPES));
    expect(schemaOf('lobby_say').properties.text.maxLength).toBe(PAGE_SAY_CHARS);
    expect([MAX_SAY_CHARS, MAX_REQUEST_CHARS]).toEqual([PAGE_SAY_CHARS, PAGE_REQUEST_CHARS]);
  });

  it('name every tool once', () => {
    const names = ROOM_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toHaveLength(41);
  });

  it('are checked', () => {
    const update = schemaOf('world_update');
    expect(validate(update, { id: 'a', patch: { scale: null, pos: [0, 1, 2] } })).toEqual([]);
    expect(validate(update, { id: 'a', patch: { scale: 1000 } })[0]).toContain('/patch/scale');
    expect(validate(update, {})).not.toEqual([]);
    expect(validate(schemaOf('lobby_set_name'), { name: 'a\u0007' })).not.toEqual([]);
    expect(validate(schemaOf('world_events'), { max: 1.5 })).not.toEqual([]);
    const show = schemaOf('window_show');
    expect(validate(show, { id: 'board', code: 'root = Window("B", [])', on: 'lane', billboard: false })).toEqual([]);
    expect(validate(show, { id: 'board', code: 'root = Window("B", [])', billboard: true })).toEqual([]);
    expect(validate(show, { id: 'board', code: 'root = Window("B", [])', billboard: 'yes' })[0]).toContain('/billboard');
  });
});
