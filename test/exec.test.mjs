import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../snack.mjs', import.meta.url));

async function workspace(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'snack-exec-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  return cwd;
}

function run(cwd, options, command) {
  const args = [cli, 'exec', '--check', 'command behavior', '--revision', 'build-42', '--out', 'runs', ...options, '--', ...command];
  return new Promise(resolve => {
    execFile(process.execPath, args, { cwd, timeout: 5000 }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code ?? null : 0, stdout, stderr });
    });
  });
}

async function receipt(output) {
  return JSON.parse(await readFile(JSON.parse(output).receipt, 'utf8'));
}

test('accepts an expected nonzero exit and preserves complete logs', async t => {
  const cwd = await workspace(t);
  const result = await run(cwd, ['--expect-exit', '17', '--expect-stdout', 'middle', '--expect-stderr', 'error'],
    [process.execPath, '-e', 'console.log("before middle after"); console.error("an error"); process.exit(17)']);
  assert.equal(result.code, 0, result.stderr);
  const saved = await receipt(result.stdout);
  assert.equal(saved.mode, 'exec');
  assert.equal(saved.verdict, 'pass');
  assert.ok(saved.checks.every(check => check.pass));
  assert.deepEqual(saved.checks.find(check => check.name === 'stdout'),
    { name: 'stdout', actual: true, expected: 'middle', pass: true });
  assert.equal(await readFile(saved.stdout, 'utf8'), 'before middle after\n');
  assert.equal(await readFile(saved.stderr, 'utf8'), 'an error\n');
});

test('fails when output or exit does not match', async t => {
  const cwd = await workspace(t);
  const result = await run(cwd, ['--expect-exit', '3', '--expect-stdout', 'absent'],
    [process.execPath, '-e', 'console.log("present"); process.exit(4)']);
  assert.equal(result.code, 1, result.stderr);
  const saved = await receipt(result.stdout);
  assert.equal(saved.verdict, 'fail');
  assert.equal(saved.checks.find(check => check.name === 'exit').pass, false);
  assert.deepEqual(saved.checks.find(check => check.name === 'stdout'),
    { name: 'stdout', actual: false, expected: 'absent', pass: false });
  assert.equal(saved.checks.some(check => check.name === 'stderr'), false);
});

test('matches across a stream chunk and a split UTF-8 character', async t => {
  const cwd = await workspace(t);
  const expected = 'ab😀cd';
  const result = await run(cwd, ['--expect-exit', '0', '--expect-stdout', expected],
    [process.execPath, '-e', 'process.stdout.write("x".repeat(65533) + "ab😀cd" + "y".repeat(65536))']);
  assert.equal(result.code, 0, result.stderr);
  const saved = await receipt(result.stdout);
  assert.deepEqual(saved.checks.find(check => check.name === 'stdout'),
    { name: 'stdout', actual: true, expected, pass: true });
  assert.equal(await readFile(saved.stdout, 'utf8'), 'x'.repeat(65533) + expected + 'y'.repeat(65536));
});

test('matches an empty expected literal in empty output', async t => {
  const cwd = await workspace(t);
  const result = await run(cwd, ['--expect-exit', '0', '--expect-stdout', ''],
    [process.execPath, '-e', '']);
  assert.equal(result.code, 0, result.stderr);
  const saved = await receipt(result.stdout);
  assert.deepEqual(saved.checks.find(check => check.name === 'stdout'),
    { name: 'stdout', actual: true, expected: '', pass: true });
});

test('a launch failure or signal is unverified even when an exit is expected', async t => {
  const cwd = await workspace(t);
  const commands = [[join(cwd, 'missing-command')]];
  if (process.platform !== 'win32') commands.push([process.execPath, '-e', 'process.kill(process.pid, "SIGTERM")']);
  for (const command of commands) {
    const result = await run(cwd, ['--expect-exit', '0'], command);
    assert.equal(result.code, 2, result.stderr);
    const saved = await receipt(result.stdout);
    assert.equal(saved.verdict, 'unverified');
    assert.ok(saved.reason);
  }
});

test('passes arguments directly and closes stdin', async t => {
  const cwd = await workspace(t);
  const value = 'literal ; $(not-a-command)';
  const result = await run(cwd, ['--expect-exit', '0', '--expect-stdout', value],
    [process.execPath, '-e', 'process.stdin.resume(); process.stdin.on("end", () => console.log(process.argv[1]));', value]);
  assert.equal(result.code, 0, result.stderr);
  const saved = await receipt(result.stdout);
  assert.equal(await readFile(saved.stdout, 'utf8'), `${value}\n`);
  assert.deepEqual(saved.command.slice(-1), [value]);
});

test('rejects an invalid expected exit before starting', async t => {
  const cwd = await workspace(t);
  for (const value of ['-1', '256', '1.5', '']) {
    const result = await run(cwd, ['--expect-exit', value], [process.execPath, '-e', 'process.exit(0)']);
    assert.equal(result.code, 2);
    assert.equal(result.stdout, '');
    assert.match(result.stderr, /expect-exit/);
  }
});
