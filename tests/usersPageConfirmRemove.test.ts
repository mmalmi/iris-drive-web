import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('UsersPage account removal confirmation', () => {
  it('enables confirmRemove and provides a clear removeConfirmMessage on AccountSwitcher', () => {
    const src = readFileSync(new URL('../src/components/UsersPage.svelte', import.meta.url), 'utf8');
    expect(src).toMatch(/<AccountSwitcher[\s\S]*?confirmRemove=\{true\}/);
    expect(src).toMatch(/removeConfirmMessage:\s*['"][^'"]*Remove this saved profile/);
  });
});
