import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const cli = fileURLToPath(new URL('../snack.mjs', import.meta.url));

async function workspace(t) {
  const cwd = await mkdtemp(join(tmpdir(), 'snack-browser-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const opts = { cwd, env: { ...process.env, SNACK_DIR: join(cwd, 'state') } };
  return {
    cwd,
    async invoke(args, expected) {
      const result = await exec(process.execPath, [cli, ...args], { ...opts, timeout: 30_000 }).catch(error => error);
      assert.equal(result.code ?? (result.killed ? null : 0), expected, `${args[0]}: ${result.stderr || result.stdout}`);
      return result.stdout ? JSON.parse(result.stdout) : JSON.parse(result.stderr);
    },
    start(...args) {
      const child = spawn(process.execPath, [cli, 'up', ...args], { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
      const exited = once(child, 'exit');
      let stderr = '';
      child.stderr.on('data', chunk => { stderr += chunk; });
      const lines = createInterface({ input: child.stdout });
      t.after(async () => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 8_000);
        await exited;
        clearTimeout(timer);
      });
      const ready = new Promise((resolve, reject) => {
        lines.once('line', line => resolve(JSON.parse(line)));
        exited.then(() => reject(new Error(`up exited before ready: ${stderr}`)), reject);
      });
      ready.catch(() => {});
      return { child, exited, ready };
    },
  };
}

async function listen(t, handler) {
  const server = createServer(handler).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  return `http://127.0.0.1:${server.address().port}`;
}

async function untilFile(path) {
  for (let i = 0; i < 300; i++) {
    if (await readFile(path, 'utf8').catch(() => null) !== null) return;
    await delay(20);
  }
  throw new Error(`Missing marker: ${path}`);
}

async function record(result, verdict) {
  assert.equal(result.verdict, verdict);
  return JSON.parse(await readFile(result.receipt, 'utf8'));
}

async function png(path) {
  assert.equal((await readFile(path)).subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
}

const notesPage = `<!doctype html><title>Notes</title><main>
<h1>Notes</h1><form><label>Note <input id="note" required></label><button>Save note</button></form>
<p role="status"></p><a href="/about">About Notes</a></main><script>
const field = document.querySelector('input'), status = document.querySelector('[role=status]');
status.textContent = localStorage.getItem('note') || 'No note yet';
document.querySelector('form').onsubmit = event => {
  event.preventDefault(); localStorage.setItem('note', field.value);
  sessionStorage.setItem('edited', 'yes'); status.textContent = field.value;
  console.error('notes log for verification');
  throw new Error('notes page error for verification');
};</script>`;

test('drives the Notes app, keeps session state, and proves persistence on the loaded build', { timeout: 90_000 }, async t => {
  const work = await workspace(t);
  let revision = 'notes-1';
  let probeFails = false;
  const url = await listen(t, (req, res) => {
    if (req.url === '/build') {
      res.writeHead(probeFails ? 503 : 200).end(revision);
      return;
    }
    if (req.url === '/no-document') {
      res.writeHead(204, { 'X-Snack-Revision': 'notes-other' }).end();
      return;
    }
    if (req.url === '/redirect') {
      res.writeHead(302, { Location: '/', 'X-Snack-Revision': 'notes-other' }).end();
      return;
    }
    const wrongBuild = req.url === '/wrong-build';
    const build = wrongBuild ? 'notes-other' : revision;
    res.writeHead(wrongBuild ? 300 : 200, { 'content-type': 'text/html', ...(build ? { 'X-Snack-Revision': build } : {}) });
    const body = build === 'notes-broken'
      ? notesPage.replace("localStorage.setItem('note', field.value);", '')
      : notesPage;
    res.end(req.url === '/about' ? '<title>About</title><h1>About Notes</h1>' : body);
  });
  const cli = work.invoke;
  assert.equal((await cli(['doctor'], 1)).session, 'unavailable');
  const up = work.start(url, '--revision-url', '/build');
  await up.ready;
  assert.match((await cli(['up', url], 2)).error, /already|running|reservation|occupied/i);
  assert.equal((await cli(['doctor'], 0)).loadedRevision, 'notes-1');
  await cli(['goto', '/no-document'], 2);
  await cli(['eval', "history.pushState(null, '', '/client-route')"], 0);
  assert.equal((await cli(['doctor'], 0)).loadedRevision, 'notes-1');
  assert.equal((await cli(['goto', '/redirect'], 0)).revision, 'notes-1');
  assert.match((await cli(['snapshot', 'main'], 0)).aria, /No note yet/);
  await cli(['fill', '#note', 'first note'], 0);
  assert.equal((await cli(['eval', 'document.querySelector("#note").value'], 0)).result, 'first note');
  await cli(['press', '#note', 'Enter'], 0);
  assert.match((await cli(['reload'], 0)).aria, /first note/);
  assert.match((await cli(['join', '#note', 'second note', 'button'], 0)).aria, /second note/);
  assert.deepEqual((await cli(['storage'], 0)).sessionStorage, { edited: 'yes' });
  const messages = (await cli(['console', '--errors'], 0)).entries;
  assert.ok(messages.some(event => event.text === 'notes log for verification'));
  assert.ok(messages.some(event => event.message === 'notes page error for verification'));
  assert.ok((await cli(['network'], 0)).entries.some(event => event.status === 200 && event.url === `${url}/`));
  await png((await cli(['screenshot'], 0)).path);
  assert.equal((await cli(['reset', '--dry-run'], 0)).wouldClear.localStorage.note, 'second note');
  assert.equal((await cli(['storage'], 0)).localStorage.note, 'second note');
  assert.match((await cli(['reset'], 0)).aria, /No note yet/);
  assert.deepEqual((await cli(['storage'], 0)).sessionStorage, {});
  assert.match((await cli(['click', 'a'], 0)).aria, /About Notes/);
  assert.match((await cli(['goto', '/'], 0)).aria, /Save note/);
  await cli(['join', '#note', 'interactive', 'button'], 0);

  await writeFile(join(work.cwd, 'prove.mjs'), `export async function prove({page, check}) {
    const status = page.getByRole('status');
    check('fresh context has no note', await status.innerText(), 'No note yet');
    await page.getByRole('textbox').fill('survive reload');
    await page.getByRole('button', {name: 'Save note'}).click();
    await page.reload();
    check('note survives reload', await status.innerText(), 'survive reload');
  }`);
  const proof = await cli(['prove', 'prove.mjs', '--revision', 'notes-1'], 0);
  assert.deepEqual((await record(proof, 'pass')).checks.map(check => check.actual), ['No note yet', 'survive reload']);
  await png(proof.screenshot);
  revision = 'notes-broken';
  const baseline = await cli(['prove', 'prove.mjs', '--revision', 'notes-broken'], 1);
  const before = await record(baseline, 'fail');
  assert.equal(before.checks[1].actual, 'No note yet');
  await png(baseline.screenshot);
  revision = 'notes-1';
  const failed = await cli(['prove', 'prove.mjs', '--revision', 'other-build'], 2);
  await record(failed, 'unverified');
  assert.equal((await cli(['storage'], 0)).localStorage.note, 'interactive');
  await writeFile(join(work.cwd, 'wrong.mjs'), `export function prove({check}) { check('wrong assertion', 'actual', 'expected'); }`);
  const failure = await cli(['prove', 'wrong.mjs', '--revision', 'notes-1'], 1);
  assert.equal((await record(failure, 'fail')).checks[0].expected, 'expected');
  await record(proof, 'pass');
  await writeFile(join(work.cwd, 'mixed.mjs'), `export async function prove({page, check}) {
    const start = page.url();
    await page.goto(new URL('/wrong-build', start).href);
    check('the observed page has notes', await page.title(), 'Notes');
    await page.goto(start);
  }`);
  await record(await cli(['prove', 'mixed.mjs', '--revision', 'notes-1'], 2), 'unverified');
  assert.equal((await cli(['doctor'], 0)).lastProof.current, false);
  await writeFile(join(work.cwd, 'blank.mjs'), `export async function prove({page, check}) {
    const start = page.url();
    await page.goto('about:blank');
    check('blank page title', await page.title(), '');
    await page.goto(start);
  }`);
  await record(await cli(['prove', 'blank.mjs', '--revision', 'notes-1'], 2), 'unverified');
  await record(await cli(['prove', 'prove.mjs', '--revision', 'notes-2'], 2), 'unverified');
  revision = 'notes-2';
  const stale = await cli(['doctor'], 1);
  assert.equal(stale.status, 'stale');
  assert.equal(stale.lastProof.current, false);
  await cli(['reload'], 0);
  const reloaded = await cli(['doctor'], 0);
  assert.equal(reloaded.loadedRevision, 'notes-2');
  assert.equal(reloaded.lastProof.current, false);
  probeFails = true;
  const missing = await cli(['doctor'], 1);
  assert.notEqual(missing.status, 'ready');
  assert.equal((await cli(['prove', 'prove.mjs', '--revision', 'notes-2'], 2)).verdict, 'unverified');
  probeFails = false;
  revision = '';
  await cli(['reload'], 0);
  assert.equal((await cli(['prove', 'prove.mjs', '--revision', 'notes-2'], 2)).verdict, 'unverified');
  assert.equal((await cli(['down'], 0)).stopped, true);
  assert.deepEqual(await up.exited, [0, null]);
  assert.equal((await cli(['doctor'], 1)).session, 'unavailable');
});

test('judges delivery copy in a separate app and will not stop an active check', { timeout: 90_000 }, async t => {
  const work = await workspace(t);
  let revision = 'delivery-3';
  const url = await listen(t, (_, res) => res.writeHead(200, { 'content-type': 'text/html' }).end(`
    <title>Order delivery</title><meta name="snack-revision" content="${revision}">
    <h1>Delivery options</h1><button>Standard delivery</button><p role="status"></p>
    <script>document.querySelector('button').onclick = () => document.querySelector('p').textContent = 'Estimated: 3 days';</script>`));
  const up = work.start(url);
  await up.ready;
  await writeFile(join(work.cwd, 'judge.mjs'), `
    import {writeFile, readFile} from 'node:fs/promises';
    import {setTimeout as delay} from 'node:timers/promises';
    export async function collect({page}) {
      await page.getByRole('button').click();
      return {message: await page.getByRole('status').innerText()};
    }
    export async function judge({evidence}) {
      await writeFile(new URL('./observed', import.meta.url), 'ready');
      for (let i = 0; i < 300; i++) {
        const verdict = await readFile(new URL('./decision', import.meta.url), 'utf8').catch(() => '');
        if (verdict) return {verdict, reason: evidence.message};
        await delay(20);
      }
      throw new Error('No decision');
    }
  `);
  const cli = work.invoke;
  const options = ['judge', 'judge.mjs', '--revision', 'delivery-3'];
  const judgment = cli(options, 0);
  judgment.catch(() => {});
  await untilFile(join(work.cwd, 'observed'));
  assert.match((await cli(['down'], 2)).error, /busy|in progress/i);
  await writeFile(join(work.cwd, 'decision'), 'pass');
  const decision = await judgment;
  assert.deepEqual((await record(decision, 'pass')).evidence, { message: 'Estimated: 3 days' });
  await png(decision.screenshot);
  assert.equal((await cli(['doctor'], 0)).lastProof, null);
  for (const [answer, exit, verdict] of [['fail', 1, 'fail'], ['unverified', 2, 'unverified'], ['bad-format', 2, 'unverified']]) {
    await writeFile(join(work.cwd, 'decision'), answer);
    await record(await cli(options, exit), verdict);
  }
  await rm(join(work.cwd, 'decision'));
  await rm(join(work.cwd, 'observed'));
  const interrupted = cli(options, 2);
  interrupted.catch(() => {});
  await untilFile(join(work.cwd, 'observed'));
  revision = 'delivery-4';
  await writeFile(join(work.cwd, 'decision'), 'pass');
  await record(await interrupted, 'unverified');
  if (process.platform !== 'win32') {
    await rm(join(work.cwd, 'observed'));
    await rm(join(work.cwd, 'decision'));
    const cancelled = cli(['judge', 'judge.mjs', '--revision', 'delivery-4'], 2);
    cancelled.catch(() => {});
    await untilFile(join(work.cwd, 'observed'));
    up.child.kill('SIGHUP');
    assert.deepEqual(await up.exited, [2, null]);
    assert.equal((await cancelled).receipt, undefined);
    assert.match((await cli(['up', url], 2)).error, /reserved/);
    return;
  }
  await cli(['down'], 0);
  assert.deepEqual(await up.exited, [0, null]);
});

const ownedServer = `
  const {createServer} = require('node:http');
  const {writeFileSync} = require('node:fs');
  const [port, mode] = process.argv.slice(1);
  const server = createServer((req, res) => {
    if (mode === 'hold') { writeFileSync('navigation-started', 'yes'); return; }
    res.writeHead(200, {'content-type':'text/html', 'x-snack-revision':'owned-1'}).end('<h1>Owned server</h1>');
  });
  server.listen(Number(port), '127.0.0.1');
`;

async function unusedPort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

test('down stops a server launched by up, and interrupted startup releases its reservation', {
  timeout: 90_000, skip: process.platform === 'win32',
}, async t => {
  const work = await workspace(t);
  const occupied = await listen(t, (_, res) => res.end('<h1>External server</h1>'));
  const wrong = work.start(occupied, '--', process.execPath, '-e', 'setInterval(() => {}, 1000)');
  await assert.rejects(wrong.ready, /already listening/);
  assert.deepEqual(await wrong.exited, [2, null]);
  const port = await unusedPort();
  const url = `http://127.0.0.1:${port}`;
  const command = ['--', process.execPath, '-e', ownedServer, String(port)];
  const held = work.start(url, ...command, 'hold');
  await untilFile(join(work.cwd, 'navigation-started'));
  assert.equal((await work.invoke(['doctor'], 1)).session, 'unavailable');
  assert.match((await work.invoke(['up', url], 2)).error, /already|running|reservation|occupied/i);
  held.child.kill('SIGTERM');
  assert.deepEqual(await held.exited, [0, null]);
  await assert.rejects(fetch(url), /fetch failed/);
  const fresh = work.start(url, ...command, 'serve');
  await fresh.ready;
  assert.match((await work.invoke(['snapshot'], 0)).aria, /Owned server/);
  assert.equal((await work.invoke(['down'], 0)).stopped, true);
  assert.deepEqual(await fresh.exited, [0, null]);
  await assert.rejects(fetch(url), /fetch failed/);
});
