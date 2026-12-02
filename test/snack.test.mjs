import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../snack.mjs', import.meta.url));

async function workspace(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'snack-test-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

function args(command, revision = 'build-42') {
  return [cli, 'run', '--check', 'release contains the approved change', '--revision', revision,
    '--out', 'runs', '--', ...command];
}

function command(cwd, argv) {
  return new Promise((resolve) => {
    execFile(process.execPath, argv, { cwd, timeout: 5000 }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code ?? null : 0, stdout, stderr });
    });
  });
}

async function receipt(stdout) {
  const output = JSON.parse(stdout);
  return JSON.parse(await readFile(output.receipt, 'utf8'));
}

test('runs in the caller’s checkout and keeps independent evidence for concurrent attempts', async (t) => {
  const cwd = await workspace(t);
  const children = [['first run', 'a', 'b'], ['second ; run', 'b', 'a']].map(([marker, ready, peer]) =>
    command(cwd, args([process.execPath, '-e', `
      const fs = require('node:fs/promises');
      const { setTimeout: delay } = require('node:timers/promises');
      const [value, ready, peer] = process.argv.slice(1);
      (async () => {
        await fs.writeFile(ready, '');
        const deadline = Date.now() + 2000;
        while (!(await fs.stat(peer).catch(() => null))) {
          if (Date.now() >= deadline) throw new Error('peer did not start');
          await delay(10);
        }
        await fs.writeFile(process.env.SNACK_ARTIFACT_DIR + '/state.txt', value);
        console.log(process.cwd());
        console.error(value);
      })().catch((error) => { console.error(error); process.exitCode = 1; });
    `, marker, ready, peer])));
  const [first, second] = await Promise.all(children);
  assert.equal(first.code, 0);
  assert.equal(second.code, 0);
  const [a, b] = await Promise.all([receipt(first.stdout), receipt(second.stdout)]);
  assert.equal(a.verdict, 'pass');
  assert.equal(a.revision, 'build-42');
  assert.notEqual(a.artifactDir, b.artifactDir);
  const expectedCwd = await realpath(cwd);
  for (const record of [a, b]) {
    assert.equal((await readFile(record.stdout, 'utf8')).trim(), expectedCwd);
  }
  assert.equal(await readFile(join(a.artifactDir, 'state.txt'), 'utf8'), 'first run');
  assert.equal(await readFile(join(b.artifactDir, 'state.txt'), 'utf8'), 'second ; run');
  assert.equal(await readFile(b.stderr, 'utf8'), 'second ; run\n');
});

test('distinguishes failed assertions from a verifier that cannot run or finish', async (t) => {
  const cwd = await workspace(t);
  for (const [child, exit, verdict, verifierExit, signal] of [
    [[process.execPath, '-e', 'process.exit(1)'], 1, 'fail', 1, null],
    [[process.execPath, '-e', 'process.exit(5)'], 2, 'unverified', 5, null],
    [[process.execPath, '-e', 'process.kill(process.pid, "SIGTERM")'], 2, 'unverified', null, 'SIGTERM'],
    [[join(cwd, 'no-such-verifier')], 2, 'unverified', null, null],
  ]) {
    if (signal && process.platform === 'win32') continue;
    const result = await command(cwd, args(child));
    assert.equal(result.code, exit, result.stderr);
    const saved = await receipt(result.stdout);
    assert.equal(saved.verdict, verdict);
    assert.equal(saved.verifierExit, verifierExit);
    assert.equal(saved.signal, signal);
    if (verifierExit === null && signal === null) assert.match(saved.error, /ENOENT/);
  }
});

test('rejects missing arguments and a blank revision before creating output', async (t) => {
  const cwd = await workspace(t);
  const bare = await command(cwd, [cli]);
  assert.equal(bare.code, 2);
  assert.match(bare.stderr, /Usage:/);
  const result = await command(cwd, args([process.execPath, '-e', 'process.exit(0)'], ' '));
  assert.equal(result.code, 2);
  assert.match(result.stderr, /--revision/);
  assert.deepEqual(await readdir(cwd), []);
});

test('does not report a pass if it cannot publish the receipt', async (t) => {
  const cwd = await workspace(t);
  const result = await command(cwd, args([process.execPath, '-e', `
    const { mkdirSync } = require('node:fs');
    const { join } = require('node:path');
    mkdirSync(join(process.env.SNACK_ARTIFACT_DIR, '..', 'receipt.json'));
  `]));
  assert.equal(result.code, 2, result.stderr);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, /receipt\.json/);
});

test('an interrupted invocation cannot leave a completed receipt', { skip: process.platform === 'win32' }, async (t) => {
  const cwd = await workspace(t);
  const child = spawn(process.execPath, args([process.execPath, '-e',
    'const parent = process.ppid; console.log("started");' +
    'setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 10);']), { cwd, stdio: 'ignore' });
  const closed = once(child, 'close');
  t.after(() => child.kill('SIGKILL'));
  const root = join(cwd, 'runs');
  let directory;
  for (let tries = 0; tries < 100; tries++) {
    const [name] = await readdir(root).catch(() => []);
    if (name) {
      directory = join(root, name);
      if ((await readFile(join(directory, 'stdout.log'), 'utf8').catch(() => '')).includes('started')) break;
    }
    await delay(10);
  }
  assert.ok(directory, 'the verifier must have started');
  assert.match(await readFile(join(directory, 'stdout.log'), 'utf8'), /started/);
  child.kill('SIGKILL');
  assert.deepEqual(await closed, [null, 'SIGKILL']);
  await assert.rejects(readFile(join(directory, 'receipt.json')), { code: 'ENOENT' });
});
