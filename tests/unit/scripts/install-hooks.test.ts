import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const SCRIPT = resolve(process.cwd(), 'scripts/install-hooks.sh');
const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

describe('scripts/install-hooks.sh', () => {
  let root: string;
  let main: string;
  let wt: string;

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'install-hooks-'));
    main = join(root, 'main');
    wt = join(root, 'wt');
    execFileSync('git', ['init', '-q', main]);
    git(main, '-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init');
    git(main, 'worktree', 'add', '-q', '-b', 'wt-branch', wt);
  });
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  const run = (cwd: string) =>
    spawnSync('bash', [SCRIPT], {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' },
    });

  it('installs the pre-push hook in a main checkout', () => {
    const r = run(main);
    expect(r.status, r.stderr).toBe(0);
    const hook = join(main, '.git/hooks/pre-push');
    expect(readFileSync(hook, 'utf8')).toContain('pnpm verify:arch');
    expect(statSync(hook).mode & 0o111).toBeTruthy();
  });

  it('works in a git worktree where .git is a file', () => {
    expect(statSync(join(wt, '.git')).isFile()).toBe(true);
    const r = run(wt);
    expect(r.status, r.stderr).toBe(0);
    const hooksDir = resolve(wt, git(wt, 'rev-parse', '--git-path', 'hooks'));
    expect(existsSync(join(hooksDir, 'pre-push'))).toBe(true);
  });

  it('leaves hooks alone when core.hooksPath is configured', () => {
    git(wt, 'config', 'core.hooksPath', join(root, 'readonly-hooks'));
    const r = run(wt);
    git(wt, 'config', '--unset', 'core.hooksPath');
    expect(r.status, r.stderr).toBe(0);
    expect(existsSync(join(root, 'readonly-hooks'))).toBe(false);
  });
});
