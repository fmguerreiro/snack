import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { chromium } from 'playwright';
import { prove } from '../browser-evidence.mjs';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../snack.mjs', import.meta.url));

test('CLI receipts identify proofs relative to the caller worktree', { timeout: 90_000 }, async t => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'snack-proof-path-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const roots = [join(dir, 'first'), join(dir, 'second')];
  for (const root of roots) {
    await mkdir(join(root, 'nested'), { recursive: true });
    await exec('git', ['init', '-q', root]);
    await writeFile(join(root, 'proof.yaml'), "steps:\n  - expectVisible:\n      selector: 'body'\n");
    await writeFile(join(root, 'judge.mjs'), `
      export async function collect() { return { observed: true }; }
      export async function judge() { return { verdict: 'pass', reason: 'observed' }; }
    `);
  }
  const server = createServer((req, res) => {
    if (req.url === '/build') return res.end('build-1');
    res.writeHead(200, { 'content-type': 'text/html', 'x-snack-revision': 'build-1' });
    res.end('<!doctype html><body>Ready</body>');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const env = { ...process.env, SNACK_DIR: join(dir, 'state') };
  const child = spawn(process.execPath, [cli, 'up', url, '--revision-url', `${url}/build`], {
    cwd: roots[0], env, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = once(child, 'exit');
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill('SIGTERM');
    const timer = setTimeout(() => child.kill('SIGKILL'), 8_000);
    await exited;
    clearTimeout(timer);
  });
  const lines = createInterface({ input: child.stdout });
  await Promise.race([
    once(lines, 'line'),
    exited.then(() => { throw new Error(`up exited before ready: ${stderr}`); }),
  ]);

  async function receipt(cwd, command, module) {
    let stdout;
    try {
      ({ stdout } = await exec(process.execPath, [cli, command, module, '--revision', 'build-1'], {
        cwd, env, timeout: 30_000,
      }));
    } catch (error) {
      throw new Error(`${command} failed (exit ${error.code})\nstdout:\n${error.stdout}\nstderr:\n${error.stderr}`, { cause: error });
    }
    const result = JSON.parse(stdout);
    assert.equal(result.verdict, 'pass');
    return JSON.parse(await readFile(result.receipt, 'utf8'));
  }

  for (const root of roots) {
    const cwd = join(root, 'nested');
    assert.equal((await receipt(cwd, 'prove', '../proof.yaml')).proofPath, 'proof.yaml');
    assert.equal((await receipt(cwd, 'judge', '../judge.mjs')).proofPath, 'judge.mjs');
  }
  const outside = await receipt(join(roots[0], 'nested'), 'prove', join(roots[1], 'proof.yaml'));
  assert.equal(Object.hasOwn(outside, 'proofPath'), false);
  assert.equal(outside.module, join(roots[1], 'proof.yaml'));
});

test('YAML proofs validate before acting and use the browser evidence pipeline', { timeout: 90_000 }, async t => {
  const dir = await mkdtemp(join(tmpdir(), 'snack-yaml-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let actionCount = 0;
  let failNavigation = false;
  const server = createServer((req, res) => {
    if (req.url === '/build') return res.end('build-1');
    if (req.url === '/acted') actionCount++;
    res.writeHead(failNavigation ? 503 : 200, { 'content-type': 'text/html', 'x-snack-revision': 'build-1' });
    res.end(`<!doctype html><input id="entry"><button id="save">Save</button><a id="act" href="/acted">Act</a>
      <p id="result"></p><div id="hidden" hidden>Hidden</div><script>
      const input = document.querySelector('#entry');
      const result = document.querySelector('#result');
      result.textContent = localStorage.getItem('value') || 'empty';
      input.addEventListener('keydown', e => { if (e.key === 'Enter') input.value += '!'; });
      document.querySelector('#save').onclick = () => {
        setTimeout(() => {
          localStorage.setItem('value', input.value); result.textContent = input.value;
        }, 300);
      };
      </script>`);
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const url = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const state = { dir, url, revisionUrl: `${url}/build`, browser, signal: new AbortController().signal };
  async function run(source, revision = 'build-1', filename = 'proof.yaml') {
    const module = join(dir, filename);
    await writeFile(module, source);
    const result = await prove(state, { module, revision });
    return { result, receipt: JSON.parse(await readFile(result.receipt, 'utf8')) };
  }

  const flow = `steps:
  - expectText: {selector: '#result', equals: empty, name: 'fresh context'}
  - fill: {selector: '#entry', value: hello}
  - press: {selector: '#entry', key: Enter}
  - click: '#save'
  - expectText: {selector: '#result', equals: 'hello!'}
  - reload: true
  - expectText: {selector: '#result', equals: 'hello!', name: persisted}
  - expectVisible: {selector: '#result'}
  - expectVisible: {selector: '#hidden', equals: false}
  - expectVisible: {selector: '#absent', equals: false}
`;
  const passing = await run(flow, 'build-1', 'proof.yml');
  assert.equal(passing.result.verdict, 'pass');
  assert.deepEqual(passing.receipt.checks.map(check => check.actual), ['empty', 'hello!', 'hello!', true, false, false]);
  assert.equal(passing.receipt.checks[2].name, 'persisted');
  assert.equal(passing.receipt.revisions.before, 'build-1');
  assert.equal(passing.receipt.revisions.after, 'build-1');
  assert.equal(passing.receipt.revisions.live, 'build-1');
  assert.equal((await readFile(passing.result.screenshot)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
  assert.ok(passing.receipt.events.some(event => event.url === `${url}/`));

  const mismatch = await run(`steps:\n  - expectText: {selector: '#result', equals: wrong}\n  - expectVisible: {selector: '#hidden'}\n`);
  assert.equal(mismatch.result.verdict, 'fail');
  assert.deepEqual(mismatch.receipt.checks.map(check => check.pass), [false, false]);
  assert.deepEqual(mismatch.receipt.checks.map(check => check.actual), ['empty', false]);

  const invalid = `steps:\n  - click: '#act'\n  - expectText: {selector: '#result', equals: empty, typo: true}\n`;
  const rejected = await run(invalid);
  assert.equal(rejected.result.verdict, 'unverified');
  assert.equal(actionCount, 0);
  assert.deepEqual(rejected.receipt.checks, []);
  assert.match(rejected.result.reason, /schema/i);

  for (const source of [
    `steps:\n  - click: '#act'\n`,
    `steps:\n  - click: '#act'\n    reload: true\n  - expectVisible: {selector: '#result'}\n`,
    `steps:\n  - expectText: {selector: '#result', equals: empty, equals: wrong}\n`,
    `steps:\n  - expectVisible: &assertion {selector: '#result'}\n  - expectVisible: *assertion\n`,
    `steps:\n  - expectVisible: {selector: '#result', equals: 'false'}\n`,
  ]) {
    assert.equal((await run(source)).result.verdict, 'unverified');
    assert.equal(actionCount, 0);
  }

  const wrongRevision = await run(flow, 'wrong-build');
  assert.equal(wrongRevision.result.verdict, 'unverified');
  assert.match(wrongRevision.result.reason, /before verification/);
  assert.equal(actionCount, 0);

  failNavigation = true;
  const failedLoad = await run(invalid);
  assert.equal(failedLoad.result.verdict, 'unverified');
  assert.match(failedLoad.result.reason, /App load returned HTTP 503/);
  assert.doesNotMatch(failedLoad.result.reason, /schema/i);
  assert.equal(actionCount, 0);
});
