import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, rename, rm, rmdir, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';

const host = '127.0.0.1';
const endpoint = '/control';
const reservation = dir => join(dir, 'browser-session');
const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const message = error => error instanceof Error ? error.message : String(error);

function isMainNavigation(page, request) {
  if (!request.isNavigationRequest() || request.resourceType() !== 'document') return false;
  try {
    return request.frame() === page.mainFrame();
  } catch {
    return false; // Playwright can report navigation requests before creating their frame.
  }
}

export function watch(page, events) {
  let revision = null;
  let pending;
  const document = { read: () => revision, onCommit: undefined };
  function add(event) {
    events.push(event);
    if (events.length > 500) events.splice(0, events.length - 500);
  }
  page.on('response', response => {
    const status = response.status();
    const request = response.request();
    if (isMainNavigation(page, request) && status !== 204 && status !== 205 &&
        !(status >= 300 && status < 400 && status !== 304)) {
      pending = { request, revision: response.headers()['x-snack-revision'] ?? null };
    }
    add({ type: 'response', url: response.url(), status });
  });
  page.on('framenavigated', frame => {
    if (frame !== page.mainFrame()) return;
    const url = frame.url();
    const networkDocument = /^https?:/.test(url);
    if (networkDocument && pending?.request.url() !== url.replace(/#.*$/, '')) return;
    revision = networkDocument ? pending.revision : null;
    pending = undefined;
    document.onCommit?.(url, revision);
  });
  page.on('requestfailed', request => {
    if (pending?.request === request) pending = undefined;
    add({ type: 'requestfailed', url: request.url(), error: request.failure()?.errorText });
  });
  page.on('console', entry => add({ type: 'console', level: entry.type(), text: entry.text() }));
  page.on('pageerror', error => add({ type: 'pageerror', message: error.message }));
  page.on('load', () => add({ type: 'load', url: page.url() }));
  return document;
}

async function requireFreePort(url, signal) {
  const { hostname, port, protocol } = new URL(url);
  const socket = createConnection({
    host: hostname.replace(/^\[|\]$/g, ''),
    port: Number(port || (protocol === 'https:' ? 443 : 80)),
    signal: AbortSignal.any([signal, AbortSignal.timeout(2_000)]),
  });
  try {
    await once(socket, 'connect');
    throw new Error(`A server is already listening at ${url}. Omit the server command to use it.`);
  } catch (error) {
    if (error.code !== 'ECONNREFUSED') throw error;
  } finally {
    socket.destroy();
  }
}

function startApp([executable, ...args], stop) {
  const child = spawn(executable, args, { stdio: ['ignore', 2, 2] });
  const closed = new Promise(resolve => child.once('close', resolve));
  child.on('error', error => stop(new Error(`App process: ${error.message}`, { cause: error })));
  child.once('exit', (code, signal) => stop(new Error(`App process exited (${signal ?? `code ${code}`})`)));
  return async () => {
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) {
      await closed;
      return;
    }
    child.kill('SIGTERM');
    const force = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 2_000);
    try {
      await closed;
    } finally {
      clearTimeout(force);
    }
  };
}

async function load(page, url, retry, signal) {
  const until = performance.now() + 30_000;
  while (true) {
    signal.throwIfAborted();
    try {
      const response = await page.goto(url, { timeout: Math.max(1, until - performance.now()) });
      if (!retry || !response || response.status() < 500) return;
      throw new Error(`HTTP ${response.status()} from ${url}`);
    } catch (error) {
      signal.throwIfAborted();
      const remaining = until - performance.now();
      if (!retry || remaining <= 0) throw error;
      await delay(Math.min(100, remaining), undefined, { signal });
      if (performance.now() >= until) throw error;
    }
  }
}

function reply(res, status, payload) {
  if (res.destroyed) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, { 'Content-Type': 'application/json', Connection: 'close', 'Cache-Control': 'no-store' });
  res.end(body);
}

async function readPayload(req, res) {
  let size = 0;
  const chunks = [];
  try {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      size += chunk.length;
      if (size > 1_048_576) {
        reply(res, 413, { error: 'Control request is too large' });
        req.resume();
        return;
      }
      chunks.push(chunk);
    }
    const payload = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)));
    if (isObject(payload) && typeof payload.name === 'string' && payload.name &&
        (payload.name === 'down' && payload.args === undefined || Array.isArray(payload.args) && payload.args.every(arg => typeof arg === 'string')) &&
        (payload.name === 'down' && payload.options === undefined || isObject(payload.options))) return payload;
  } catch {
    // Invalid JSON, encoding, or an incomplete request cannot reach the handler.
  }
  reply(res, 400, { error: 'Invalid control request' });
}

function createControl(token, dispatch) {
  const server = createServer({ requestTimeout: 10_000 }, async (req, res) => {
    if (req.headers.host !== `${host}:${server.address()?.port}` || req.headers.origin !== undefined ||
        req.headers['sec-fetch-site'] !== undefined || req.headers.authorization !== `Bearer ${token}`) {
      reply(res, 403, { error: 'Control request is not authorized' });
    } else if (req.method !== 'POST' || req.url !== endpoint) {
      reply(res, 405, { error: 'Control requires POST /control' });
    } else if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
      reply(res, 415, { error: 'Control requires application/json' });
    } else {
      const payload = await readPayload(req, res);
      if (payload) await dispatch(payload, res);
    }
    req.resume();
  });
  return server;
}

export async function serve({ dir, url, revisionUrl, headless, command }, handle) {
  const lock = reservation(dir);
  const record = join(lock, 'control.json');
  const temporary = join(lock, 'control.tmp');
  const token = randomBytes(32).toString('hex');
  const controller = new AbortController();
  const { signal } = controller;
  const stopped = Promise.withResolvers();
  const released = Promise.withResolvers();
  let locked = false, ready = false;
  let browser, browserClosing, closeApp, active, downResponse, state, shutdownDeadline;

  function closeBrowser() {
    if (browser && !browserClosing) browserClosing = browser.close().then(() => null, error => error);
    return browserClosing;
  }
  function stop(error = null) {
    if (signal.aborted) return;
    controller.abort();
    shutdownDeadline = setTimeout(() => {
      console.error(`Snack shutdown timed out. The reservation at ${lock} was retained.`);
      process.exit(2);
    }, 5_000);
    closeBrowser();
    stopped.resolve(error);
  }
  function unavailable() {
    if (signal.aborted) return 'Browser session is stopping';
    if (!ready) return 'Browser session is starting';
    if (active) return 'Browser session is busy';
    return null;
  }
  async function dispatch(payload, res) {
    const blocked = unavailable();
    if (blocked) return reply(res, 409, { error: blocked });
    if (payload.name === 'down') {
      downResponse = new Promise(resolve => res.once('close', resolve));
      stop();
      const error = await released.promise;
      if (error) reply(res, 500, { error: message(error) });
      else reply(res, 200, { data: { stopped: true } });
      return;
    }
    active = Promise.resolve().then(() => handle(state, payload));
    try {
      reply(res, 200, { data: await active ?? null });
    } catch (error) {
      reply(res, 500, { error: message(error) });
    } finally {
      active = undefined;
    }
  }

  const server = createControl(token, dispatch);
  server.on('error', stop);
  const interrupt = () => stop();
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  process.on('SIGHUP', interrupt);
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    signal.throwIfAborted();
    try {
      await mkdir(lock, { mode: 0o700 });
      locked = true;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      throw new Error(`Browser session is reserved at ${lock}. Stop it with snack down, or remove the reservation only after confirming the old session is gone.`);
    }
    signal.throwIfAborted();
    if (command?.length) {
      await requireFreePort(url, signal);
      signal.throwIfAborted();
      closeApp = startApp(command, stop);
    }
    browser = await chromium.launch({ headless, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false });
    signal.throwIfAborted();
    browser.on('disconnected', () => stop(new Error('Chromium disconnected')));
    const context = await browser.newContext();
    signal.throwIfAborted();
    const page = await context.newPage();
    const events = [];
    const { read: revisionOf } = watch(page, events);
    await load(page, url, Boolean(closeApp), signal);
    signal.throwIfAborted();
    server.listen(0, host);
    await once(server, 'listening');
    signal.throwIfAborted();
    await writeFile(temporary, JSON.stringify({ port: server.address().port, token }), { flag: 'wx', mode: 0o600 });
    signal.throwIfAborted();
    await rename(temporary, record);
    signal.throwIfAborted();
    const startedAt = new Date().toISOString();
    state = { browser, page, events, dir, url, revisionUrl, headless, startedAt, revisionOf, signal };
    ready = true;
    console.log(JSON.stringify({ url, revisionUrl, headless, startedAt }));
  } catch (error) {
    stop(error);
  }

  const failure = await stopped.promise;
  const httpClosed = server.listening ? new Promise(resolve => server.close(resolve)) : null;
  let cleanupError;
  try {
    cleanupError = await closeBrowser();
    try {
      await closeApp?.();
    } catch (error) {
      cleanupError ??= error;
    }
    if (active) await active.catch(() => {});
    if (locked && !cleanupError) {
      await rm(temporary, { force: true });
      await rm(record, { force: true });
      await rmdir(lock);
    }
  } catch (error) {
    cleanupError ??= error;
  } finally {
    released.resolve(cleanupError);
    await downResponse;
    server.closeAllConnections();
    await httpClosed;
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', interrupt);
    process.off('SIGHUP', interrupt);
    clearTimeout(shutdownDeadline);
  }
  if (cleanupError) throw new Error(`Browser session cleanup incomplete at ${lock}: ${message(cleanupError)}`, { cause: cleanupError });
  if (failure) throw failure;
}

export async function request(dir, payload) {
  const lock = reservation(dir);
  let record;
  try {
    record = JSON.parse(await readFile(join(lock, 'control.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error(`No ready browser session at ${lock}. Run snack up first.`);
    throw new Error(`Cannot read browser session at ${lock}: ${message(error)}`, { cause: error });
  }
  if (!isObject(record) || !Number.isInteger(record.port) || record.port < 1 || record.port > 65535 ||
      typeof record.token !== 'string' || !/^[0-9a-f]{64}$/.test(record.token)) throw new Error(`Invalid browser session record at ${lock}`);
  let status, result;
  try {
    const body = JSON.stringify(payload);
    const req = httpRequest({
      hostname: host, port: record.port, path: endpoint, method: 'POST', agent: false,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Authorization: `Bearer ${record.token}`,
      },
    });
    const receiving = once(req, 'response');
    req.end(body);
    const [response] = await receiving;
    status = response.statusCode;
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    result = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch (error) {
    throw new Error(`Cannot reach browser session at ${lock}: ${message(error)}`, { cause: error });
  }
  if (status !== 200) throw new Error(result?.error ?? `Browser session returned HTTP ${status}`);
  return result.data;
}
