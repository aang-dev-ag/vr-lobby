import { describe, expect, it } from 'vitest';
import { CAPTURE_DEFAULT_WIDTH, CAPTURE_MAX_WIDTH, CAPTURE_MIN_WIDTH, CAPTURE_VIEWS } from '../../../scene/captureTypes.ts';
import { MAX_REQUEST_CHARS as PAGE_REQUEST_CHARS, MAX_SAY_CHARS as PAGE_SAY_CHARS } from '../../../world/agentLink.ts';
import { WORLD_ASSET_TYPES } from '../../../world/types.ts';
import { MAX_REQUEST_CHARS, MAX_SAY_CHARS } from './limits.ts';
import { ROOM_TOOLS } from './tools.ts';
import { validate } from './validate.ts';

const schemaOf = (name: string): any => ROOM_TOOLS.find((t) => t.name === name)!.inputSchema;

describe('the tool schemas', () => {
  it('take their choices and limits from the page', () => {
    const screenshot = schemaOf('picture_take').properties;
    expect(screenshot.view.enum).toEqual([...CAPTURE_VIEWS]);
    expect(screenshot.width).toMatchObject({ minimum: CAPTURE_MIN_WIDTH, maximum: CAPTURE_MAX_WIDTH, default: CAPTURE_DEFAULT_WIDTH });
    expect(schemaOf('world_spawn').properties.shape.properties.kind.enum).toEqual(['box', 'sphere', 'cylinder', 'capsule', 'cone', 'torus']);
    expect(schemaOf('asset_upload').properties.mime.enum).toEqual(Object.keys(WORLD_ASSET_TYPES));
    expect(schemaOf('chat_say').properties.text.maxLength).toBe(PAGE_SAY_CHARS);
    expect([MAX_SAY_CHARS, MAX_REQUEST_CHARS]).toEqual([PAGE_SAY_CHARS, PAGE_REQUEST_CHARS]);
  });

  it('name every tool once', () => {
    const names = ROOM_TOOLS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
  });

  it('are checked', () => {
    const update = schemaOf('world_update');
    expect(validate(update, { id: 'a', patch: { scale: null, pos: [0, 1, 2] } })).toEqual([]);
    expect(validate(update, {})).not.toEqual([]);
    expect(validate(update, { id: 'a', patch: {}, pos: [0, 1, 2] })).toEqual(['unexpected property "pos"']);
    expect(validate(schemaOf('world_get_events'), { max: 1.5 })).not.toEqual([]);
    const show = schemaOf('window_show');
    expect(validate(show, { id: 'board', code: 'root = Window("B", [])', on: 'lane', billboard: false })).toEqual([]);
    expect(validate(show, { id: 'board', code: 'root = Window("B", [])', billboard: true })).toEqual([]);
    expect(validate(show, { id: 'board', code: 'root = Window("B", [])', billboard: 'yes' })[0]).toContain('/billboard');
  });
});
