import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const SCRIPTS_DIR = resolve(__dirname, '../../../scripts');

describe('restart_api', () => {
  let dir: string;
  let killed: string;
  let release: string;

  const stub = (name: string, body: string) => {
    const path = join(dir, name);
    writeFileSync(path, `#!/bin/sh\n${body}\n`);
    chmodSync(path, 0o755);
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'restart-helper-'));
    killed = join(dir, 'killed');
    release = join(dir, 'release');
    stub(
      'sleep',
      `echo "$@" > '${dir}/delay'\ni=0\nwhile [ ! -e '${release}' ] && [ $i -lt 100 ]; do /bin/sleep 0.05; i=$((i + 1)); done`,
    );
    stub('pkill', `echo "$@" > '${killed}.tmp' && mv '${killed}.tmp' '${killed}'`);
  });

  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('closes the installer output before the delayed unraid-api restart', async () => {
    const child = spawn('python3', ['-c', 'from companion._runtime import restart_api; restart_api()'], {
      cwd: SCRIPTS_DIR,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, PYTHONDONTWRITEBYTECODE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));

    const code = await new Promise((done, fail) => {
      child.on('error', fail);
      child.on('close', done);
    });

    expect(code).toBe(0);
    expect(output).toContain('scheduled unraid-api restart in 5s');
    expect(existsSync(killed)).toBe(false);

    writeFileSync(release, '');
    await vi.waitFor(() => expect(existsSync(killed)).toBe(true), { timeout: 5000 });
    expect(readFileSync(join(dir, 'delay'), 'utf8').trim()).toBe('5');
    expect(readFileSync(killed, 'utf8').trim()).toBe('-TERM -f node /usr/local/unraid-api');
  }, 15000);
});
