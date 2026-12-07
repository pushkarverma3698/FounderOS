import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const load = (f: string): string => readFileSync(`governance/agent-setup/${f}`, 'utf8');
const claudeRaw = load('claude-settings.template.json');
const claude = JSON.parse(claudeRaw) as { permissions: { allow: string[]; deny: string[] } };

describe('agent setup templates', () => {
  it('Claude template denies credential reads and force-push', () => {
    for (const rule of [
      'Read(~/.ssh/**)',
      'Read(~/.claude/.credentials.json)',
      'Read(**/.env)',
      'Bash(git push --force*)',
      'Bash(sudo *)',
    ]) {
      expect(claude.permissions.deny).toContain(rule);
    }
  });

  it('Claude template scopes ssh to the VPS', () => {
    expect(claude.permissions.allow).not.toContain('Bash(ssh *)');
    expect(claude.permissions.allow).toContain('Bash(ssh founderos-vps *)');
  });

  it('templates carry no secrets or absolute home paths', () => {
    for (const raw of [claudeRaw]) {
      expect(raw).not.toMatch(/\/Users\/|ak_[A-Za-z0-9]{10,}|sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{16,}/);
    }
  });
});
