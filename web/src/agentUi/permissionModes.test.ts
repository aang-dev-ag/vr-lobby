import { describe, expect, it } from 'vitest';
import { confirmWords, permissionChoice, permissionKind } from './permissionModes.ts';

describe('the permission modes to choose among', () => {
  it('says in a few plain words what a known mode does, and asks before one that does not ask about everything', () => {
    expect(permissionChoice('default', 'Manual')).toEqual({ id: 'default', name: 'Manual', does: 'asks every time', confirm: false });
    expect(permissionChoice('plan', 'Plan')).toEqual({ id: 'plan', name: 'Plan', does: 'plans only', confirm: false });
    expect(permissionChoice('acceptEdits', 'Accept edits')).toEqual({ id: 'acceptEdits', name: 'Accept edits', does: 'edits files without asking', confirm: true });
    expect(permissionChoice('auto', 'Auto')).toEqual({ id: 'auto', name: 'Auto', does: 'decides routine things itself, asks about the rest', confirm: true });
    expect(permissionChoice('bypassPermissions', 'Bypass permissions')).toMatchObject({ does: 'asks about nothing', confirm: true });
    // Without a name, its id.
    expect(permissionChoice('yolo').name).toBe('yolo');
  });

  it('goes by the id alone: a name is the agent’s own word', () => {
    expect(permissionKind('auto')).toBe('checks');
    // Only as it is written: no other spelling is the mode with the safety check.
    for (const id of ['Auto', 'AUTO', 'auto-edit', 'autoEdit', 'auto_approve', 'full-auto']) expect(permissionKind(id)).not.toBe('checks');
    expect(permissionChoice('bypassPermissions', 'Manual')).toMatchObject({ does: 'asks about nothing', confirm: true });
    // One that is not known is confirmed, with the agent's own words for it marked as such.
    expect(permissionChoice('build', 'Build', 'Edits   and runs\nthings')).toEqual({ id: 'build', name: 'Build', does: 'Edits and runs things', confirm: true });
    expect(permissionChoice('build')).toEqual({ id: 'build', name: 'build', does: '', confirm: true });
  });

  it('words the question before a mode goes on by what the mode does', () => {
    expect(confirmWords(permissionChoice('auto', 'Auto'))).toBe('In the mode "Auto", The agent will decide routine things itself, using its own safety check, and ask you about the rest. Turn it on?');
    expect(confirmWords(permissionChoice('acceptEdits', 'Accept edits'), 'Claude')).toBe('In the mode "Accept edits", Claude will change files without asking you, and ask about the rest. Turn it on?');
    expect(confirmWords(permissionChoice('bypassPermissions', 'Bypass'), 'Claude')).toContain('will run commands and change files without asking you');
    expect(confirmWords(permissionChoice('build', 'Build', 'Edits and runs things'), 'OpenCode')).toBe('In the mode "Build", OpenCode may then do things without asking you. It describes the mode as: Edits and runs things. Turn it on?');
  });
});
