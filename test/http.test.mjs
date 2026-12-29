import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../snack.mjs', import.meta.url));

async function setup(t, handler) {
  const cwd = await mkdtemp(join(tmpdir(), 'snack-http-'));
  const server = createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(cwd, { recursive: true, force: true });
  });
  return { cwd, url: `http://127.0.0.1:${server.address().port}` };
}

function invoke(cwd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, 'http', ...args], { cwd });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => { stdout += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function args(method, url, extra = []) {
  return [method, url, '--check', 'HTTP behavior', '--revision', 'build-42', '--out', 'runs',
    '--expect-status', '200', ...extra];
}

async function record(result) {
  const output = JSON.parse(result.stdout);
  const receipt = JSON.parse(await readFile(output.receipt, 'utf8'));
  assert.equal(output.verdict, receipt.verdict);
  return receipt;
}

test('uses manual redirects and cancels an unneeded response body', async (t) => {
  const paths = [];
  const { cwd, url } = await setup(t, (req, res) => {
    paths.push(req.url);
    if (req.url === '/redirect') {
      res.writeHead(302, { location: '/target' });
      res.end('redirect');
    } else {
      res.end('target');
    }
  });
  const result = await invoke(cwd, ['GET', `${url}/redirect`, '--check', 'redirect', '--revision', 'v1',
    '--out', 'runs', '--expect-status', '302']);
  assert.equal(result.code, 0, result.stderr);
  const receipt = await record(result);
  assert.equal(receipt.mode, 'http');
  assert.deepEqual(receipt.checks, [{ name: 'status', actual: 302, expected: 302, pass: true }]);
  assert.deepEqual(paths, ['/redirect']);
});

test('sends normalized method, JSON body and repeated headers without recording request secrets', async (t) => {
  let observed;
  const { cwd, url } = await setup(t, async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    observed = { method: req.method, url: req.url, headers: req.headers, body };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end('{"nested":{"b":false,"a":null},"count":0}');
  });
  const result = await invoke(cwd, args('post', `${url}/snack-http-secret-route?token=url-secret`, [
    '--header', 'Authorization: request-secret', '--header', 'X-Test: present',
    '--body-json', '{"password":"body-secret"}',
    '--expect-json', '{"count":0,"nested":{"a":null,"b":false}}',
  ]));
  assert.equal(result.code, 0, result.stderr);
  const receipt = await record(result);
  assert.equal(observed.method, 'POST');
  assert.equal(observed.url, '/snack-http-secret-route?token=url-secret');
  assert.equal(observed.headers.authorization, 'request-secret');
  assert.equal(observed.headers['x-test'], 'present');
  assert.equal(observed.headers['content-type'], 'application/json');
  assert.deepEqual(JSON.parse(observed.body), { password: 'body-secret' });
  assert.equal(receipt.checks[1].pass, true);
  const serializedReceipt = JSON.stringify(receipt);
  for (const [component, secret] of [
    ['URL query', 'url-secret'],
    ['authorization header', 'request-secret'],
    ['request body', 'body-secret'],
    ['URL route', '/snack-http-secret-route'],
  ]) {
    assert.ok(!serializedReceipt.includes(secret), `${component} leaked into receipt`);
  }
});

test('sends the original JSON body without rounding large identifiers', async (t) => {
  let observed;
  const { cwd, url } = await setup(t, async (req, res) => {
    observed = '';
    for await (const chunk of req) observed += chunk;
    res.end('null');
  });
  const body = '{ "id": 9007199254740993, "value": 1e400 }';
  const result = await invoke(cwd, args('POST', url, ['--body-json', body]));
  assert.equal(result.code, 0, result.stderr);
  assert.equal(observed, body);
});

test('does not compare unsupported response numbers after JSON parsing', async (t) => {
  const { cwd, url } = await setup(t, (req, res) => {
    if (req.url === '/large') res.end('{"ids":[9007199254740993]}');
    else if (req.url === '/infinite') res.end('{"value":1e400}');
    else if (req.url === '/decimal') res.end('{"value":1.00000000000000001}');
    else if (req.url === '/underflow') res.end('{"value":1e-999}');
    else res.end('{"id":9007199254740991,"value":0.100,"small":-10e-8}');
  });
  for (const [path, expectation] of [
    ['/large', '{"ids":[0]}'], ['/infinite', '{"value":0}'],
    ['/decimal', '{"value":1}'], ['/underflow', '{"value":0}'],
  ]) {
    const result = await invoke(cwd, args('GET', `${url}${path}`, ['--expect-json', expectation]));
    assert.equal(result.code, 2, result.stderr);
    const receipt = await record(result);
    assert.equal(receipt.verdict, 'unverified');
    assert.match(receipt.reason, /retain their precision/);
    assert.deepEqual(receipt.checks, [{ name: 'status', actual: 200, expected: 200, pass: true }]);
  }
  const safe = await invoke(cwd, args('GET', `${url}/safe`, ['--expect-json', '{"id":9007199254740991,"value":0.1,"small":-0.0000001}']));
  assert.equal(safe.code, 0, safe.stderr);
  assert.equal((await record(safe)).checks[1].pass, true);
});

test('rejects distinct large expected IDs that would otherwise round to the same number', async (t) => {
  let requests = 0;
  const { cwd, url } = await setup(t, (req, res) => { requests++; res.end('{"id":9007199254740993}'); });
  for (const id of ['9007199254740992', '9007199254740993']) {
    const result = await invoke(cwd, args('GET', url, ['--expect-json', `{"id":${id}}`]));
    assert.equal(result.code, 2);
    assert.match(result.stderr, /--expect-json: .*use safe integers/);
  }
  assert.equal(requests, 0);
  assert.ok(!(await readdir(cwd)).includes('runs'));
});

test('preserves falsy JSON and reports status and JSON mismatches as failures', async (t) => {
  const { cwd, url } = await setup(t, (req, res) => res.end('false'));
  const pass = await invoke(cwd, args('GET', url, ['--expect-json', 'false']));
  assert.equal(pass.code, 0, pass.stderr);
  assert.deepEqual((await record(pass)).checks[1], { name: 'json', actual: false, expected: false, pass: true });
  const mismatch = await invoke(cwd, ['GET', url, '--check', 'mismatch', '--revision', 'v1', '--out', 'runs',
    '--expect-status', '201', '--expect-json', 'null']);
  assert.equal(mismatch.code, 1, mismatch.stderr);
  assert.deepEqual((await record(mismatch)).checks, [
    { name: 'status', actual: 200, expected: 201, pass: false },
    { name: 'json', actual: false, expected: null, pass: false },
  ]);
});

test('treats non-JSON as a failed assertion and timeouts as unverified', async (t) => {
  const { cwd, url } = await setup(t, (req, res) => {
    if (req.url === '/slow') return;
    res.end('not JSON');
  });
  const invalid = await invoke(cwd, args('GET', `${url}/text`, ['--expect-json', '0']));
  assert.equal(invalid.code, 1, invalid.stderr);
  assert.equal((await record(invalid)).checks[1].pass, false);
  const timeout = await invoke(cwd, args('GET', `${url}/slow`, ['--timeout-ms', '30']));
  assert.equal(timeout.code, 2, timeout.stderr);
  const receipt = await record(timeout);
  assert.equal(receipt.verdict, 'unverified');
  assert.equal(receipt.reason, 'HTTP request timed out');
});

test('reports connection and response body read errors without leaking request details', async (t) => {
  const { cwd, url } = await setup(t, (req, res) => {
    if (req.url.startsWith('/connection')) {
      req.socket.destroy();
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('{"unfinished":');
      setImmediate(() => res.socket?.destroy());
    }
  });
  for (const path of ['/connection', '/body']) {
    const result = await invoke(cwd, args('GET', `${url}${path}?token=secret`, ['--expect-json', 'null']));
    assert.equal(result.code, 2, result.stderr);
    const receipt = await record(result);
    assert.equal(receipt.verdict, 'unverified');
    assert.equal(receipt.reason, 'HTTP request or response body could not be read');
    assert.ok(!JSON.stringify(receipt).includes('secret'));
  }
});

test('rejects invalid invocations before sending a request or creating a receipt', async (t) => {
  let requests = 0;
  const { cwd, url } = await setup(t, (req, res) => { requests++; res.end(); });
  const cases = [
    args('GET', url, ['--expect-json', '{']),
    args('GET', url, ['--expect-json', '{"ids":[9007199254740992]}']),
    args('GET', url, ['--expect-json', '{"ids":[9007199254740993]}']),
    args('GET', url, ['--expect-json', '{"value":1e400}']),
    args('POST', url, ['--body-json', '{']),
    args('GET', url, ['--body-json', 'false']),
    args('GET', url, ['--header', 'bad header']),
    args('GET', url, ['--timeout-ms', '0']),
    args('GET', url, ['--expect-status', '999']),
    args('TRACE', url),
    args('GET', url.replace('http://', 'http://user:secret@')),
    args('GET', 'file:///tmp/no'),
  ];
  for (const argv of cases) {
    const result = await invoke(cwd, argv);
    assert.equal(result.code, 2);
    assert.equal(result.stdout, '');
  }
  assert.equal(requests, 0);
  assert.ok(!(await readdir(cwd)).includes('runs'));
});
