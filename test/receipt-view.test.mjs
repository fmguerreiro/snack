import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { diffCommand, reportCommand } from '../receipt-view.mjs';

const cli = fileURLToPath(new URL('../snack.mjs', import.meta.url));
const assertion = (name, actual, expected, pass) => ({ name, actual, expected, pass });
const browser = (root, revision, checks, verdict = 'pass') => ({
  mode: 'prove', module: `${root}/proofs/login.mjs`, proofPath: 'proofs/login.mjs', revision, verdict,
  screenshot: `${root}/shot.png`, artifactDir: `${root}/artifacts`, checks,
});
const native = (revision, checks, verdict = 'pass') => ({
  mode: 'http', check: 'release endpoint', revision, verdict, checks, artifactDir: '/artifacts',
});

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'snack-receipt-view-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let index = 0;
  return async value => {
    const path = join(dir, `${index++}.json`);
    await writeFile(path, typeof value === 'string' ? value : JSON.stringify(value));
    return path;
  };
}

async function capture(command, args) {
  const output = [];
  const errors = [];
  const log = console.log;
  const error = console.error;
  console.log = value => output.push(value);
  console.error = value => errors.push(value);
  try { return { code: await command(args), output: output.join('\n'), errors: errors.join('\n') }; }
  finally { console.log = log; console.error = error; }
}

test('reports a real legacy run without reading its artifacts', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'snack-receipt-run-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = JSON.parse(execFileSync(process.execPath, [cli, 'run', '--check', 'real check', '--revision', 'rev-1', '--out', dir, '--', process.execPath, '-e', 'process.exit(0)'], { encoding: 'utf8' }));
  const rendered = await capture(reportCommand, [result.receipt]);
  assert.equal(rendered.code, 0);
  assert.match(rendered.output, /real check/);
  assert.match(rendered.output, /rev-1/);
  assert.match(rendered.output, /Stdout:/);
  assert.match(rendered.output, /Artifacts:/);
  const compared = await capture(diffCommand, [result.receipt, result.receipt]);
  assert.equal(compared.code, 0);
});

test('reports exec log paths without reading logs', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'snack-receipt-exec-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const result = JSON.parse(execFileSync(process.execPath, [cli, 'exec', '--check', 'command', '--revision', 'rev-1', '--out', dir, '--expect-exit', '0', '--', process.execPath, '-e', 'process.exit(0)'], { encoding: 'utf8' }));
  const saved = JSON.parse(await readFile(result.receipt, 'utf8'));
  await rm(saved.stdout);
  await rm(saved.stderr);
  const report = await capture(reportCommand, [result.receipt]);
  assert.equal(report.code, 0);
  assert.ok(report.output.includes(`Stdout: ${JSON.stringify(saved.stdout)}`));
  assert.ok(report.output.includes(`Stderr: ${JSON.stringify(saved.stderr)}`));
});

test('reports failed assertions and escapes untrusted control characters', async t => {
  const fixture = await workspace(t);
  const path = await fixture({ ...native('build\nforged', [assertion('status\u001b[31m', 500, 200, false)], 'fail'), reason: 'bad\rreason', artifactDir: '/tmp/\nother' });
  const result = await capture(reportCommand, [path]);
  assert.equal(result.code, 0);
  assert.match(result.output, /build\\nforged/);
  assert.match(result.output, /status\\u001b\[31m/);
  assert.match(result.output, /actual 500, expected 200/);
  assert.match(result.output, /bad\\rreason/);
  assert.match(result.output, /\/tmp\/\\nother/);
  assert.doesNotMatch(result.output, /\u001b/);
});

test('compares browser proofs across worktrees and matches named assertions independent of order', async t => {
  const fixture = await workspace(t);
  const before = await fixture(browser('/work/a', 'old', [assertion('first', 1, 1, true), assertion('second', 'ok', 'ok', true)]));
  const after = await fixture(browser('/work/b', 'new', [assertion('second', 'bad', 'ok', false), assertion('first', 1, 1, true)], 'fail'));
  for (const [left, right, direction] of [[before, after, /"pass" -> "fail"/], [after, before, /"fail" -> "pass"/]]) {
    const result = await capture(diffCommand, [left, right]);
    assert.equal(result.code, 0);
    assert.match(result.output, direction);
    assert.match(result.output, /Assertion "second" #1/);
    assert.doesNotMatch(result.output, /Assertion "first"|expected "ok" -> "ok"/);
  }
});

test('compares repeated browser assertion names by occurrence', async t => {
  const fixture = await workspace(t);
  const a = await fixture(browser('/a', 'a', [assertion('item', 1, 1, true), assertion('item', 2, 2, true)]));
  const b = await fixture(browser('/b', 'b', [assertion('item', 1, 1, true), assertion('item', 0, 2, false)], 'fail'));
  const result = await capture(diffCommand, [a, b]);
  assert.equal(result.code, 0);
  assert.match(result.output, /Assertion "item" #2: actual 2 -> 0, pass true -> false/);
  assert.doesNotMatch(result.output, /Assertion "item" #1|expected 2 -> 2/);
});

test('rejects changed proof identity, assertion set, or expectations', async t => {
  const fixture = await workspace(t);
  const original = await fixture(browser('/a', 'a', [assertion('status', 200, 200, true)]));
  const otherProof = await fixture({ ...browser('/b', 'b', [assertion('status', 200, 200, true)]), module: '/b/other/login.mjs', proofPath: 'other/login.mjs' });
  const otherName = await fixture(browser('/b', 'b', [assertion('other', 200, 200, true)]));
  const otherExpectation = await fixture(browser('/b', 'b', [assertion('status', 201, 201, true)]));
  for (const [path, reason] of [[otherProof, /different check identity/], [otherName, /assertions changed/], [otherExpectation, /assertion expectations changed/]]) {
    const result = await capture(diffCommand, [original, path]);
    assert.equal(result.code, 2);
    assert.match(result.output, reason);
  }
  const names = await capture(diffCommand, [original, otherName]);
  assert.match(names.output, /Assertion "status" #1: removed/);
  assert.match(names.output, /Assertion "other" #1: added/);
  assert.equal((names.output.match(/assertions changed/g) ?? []).length, 1);
  const expectation = await capture(diffCommand, [original, otherExpectation]);
  assert.match(expectation.output, /expected 200 -> 201/);
});

test('legacy browser identities use exact module paths', async t => {
  const fixture = await workspace(t);
  const { proofPath, ...legacy } = browser('/a', 'a', [assertion('status', 200, 200, true)]);
  const first = await fixture(legacy);
  const same = await fixture({ ...legacy, revision: 'b' });
  const other = await fixture({ ...legacy, module: '/b/proofs/login.mjs', revision: 'b' });
  assert.equal((await capture(diffCommand, [first, same])).code, 0);
  const result = await capture(diffCommand, [first, other]);
  assert.equal(result.code, 2);
  assert.match(result.output, /different check identity/);

  const current = await fixture(browser('/a', 'b', legacy.checks));
  const otherCurrent = await fixture(browser('/b', 'b', legacy.checks));
  const otherMode = await fixture({
    ...browser('/a', 'b', legacy.checks), mode: 'judge', judgment: { verdict: 'pass', reason: 'ok' },
  });
  for (const [left, right] of [[first, current], [current, first]]) {
    assert.equal((await capture(diffCommand, [left, right])).code, 0);
  }
  for (const [left, right] of [[first, otherCurrent], [otherCurrent, first], [first, otherMode], [otherMode, first]]) {
    const comparison = await capture(diffCommand, [left, right]);
    assert.equal(comparison.code, 2);
    assert.match(comparison.output, /different check identity/);
  }
});

test('unverified browser reports retain valid checks and skip malformed rows', async t => {
  const fixture = await workspace(t);
  const checks = [
    assertion('', 1, 1, true),
    { actual: 1, expected: 1, pass: true },
    { name: 'missing actual', expected: 1, pass: false },
    assertion('valid failure', 500, 200, false),
  ];
  const receipt = browser('/a', 'a', checks, 'unverified');
  const unverified = await fixture({ ...receipt, reason: 'proof failed' });
  const report = await capture(reportCommand, [unverified]);
  assert.equal(report.code, 0);
  assert.match(report.output, /Verdict: "unverified"/);
  assert.match(report.output, /Reason: "proof failed"/);
  assert.match(report.output, /Failed "valid failure"/);
  assert.doesNotMatch(report.output, /missing actual/);
  assert.equal((await capture(reportCommand, [await fixture({ ...receipt, verdict: 'fail' })])).code, 2);
  const compared = await capture(diffCommand, [unverified, unverified]);
  assert.equal(compared.code, 2);
  assert.match(compared.output, /Incomparable: unverified receipt/);
});

test('reports unverified receipts but refuses comparisons and diagnoses malformed input', async t => {
  const fixture = await workspace(t);
  const unverified = await fixture({ ...native('unknown', [], 'unverified'), reason: 'connection refused' });
  const verified = await fixture(native('known', [assertion('status', 200, 200, true)]));
  const malformed = await fixture('{');
  const invalid = await fixture(native('bad', [assertion('status', 500, 200, false)], 'pass'));
  const report = await capture(reportCommand, [unverified]);
  assert.equal(report.code, 0);
  assert.match(report.output, /connection refused/);
  const diff = await capture(diffCommand, [unverified, verified]);
  assert.equal(diff.code, 2);
  assert.match(diff.output, /unverified receipt/);
  assert.match(diff.output, /unknown/);
  assert.equal((await capture(reportCommand, [malformed])).code, 2);
  assert.equal((await capture(reportCommand, [invalid])).code, 2);
  const broken = await capture(diffCommand, [malformed, unverified]);
  assert.equal(broken.code, 2);
  assert.match(broken.errors, /Before:/);
});

test('checks legacy command identity and supports browser judgments', async t => {
  const fixture = await workspace(t);
  const legacy = { check: 'check', revision: 'a', verdict: 'pass', command: ['node', 'test'], verifierExit: 0, signal: null, stdout: '/out', stderr: '/err', artifactDir: '/artifacts' };
  const a = await fixture(legacy);
  const b = await fixture({ ...legacy, revision: 'b', command: ['node', 'other'] });
  const result = await capture(diffCommand, [a, b]);
  assert.equal(result.code, 2);
  assert.match(result.output, /different check identity/);
  const judgment = await fixture({ mode: 'judge', module: '/work/judge.mjs', revision: 'a', verdict: 'pass', screenshot: '/shot', artifactDir: '/artifacts', judgment: { verdict: 'pass', reason: 'looks right' } });
  const report = await capture(reportCommand, [judgment]);
  assert.equal(report.code, 0);
  assert.match(report.output, /looks right/);
});
