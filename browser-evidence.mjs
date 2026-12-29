import { mkdir, mkdtemp, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect, isDeepStrictEqual } from 'node:util';
import { watch } from './browser-session.mjs';
import { proveYaml } from './browser-proof.mjs';

const verdicts = ['pass', 'fail', 'unverified'];
const build = value => typeof value === 'string' && value.trim() || null;
const message = error => error instanceof Error ? error.message : String(error);
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));

async function atomicJson(path, data, signal) {
  signal.throwIfAborted();
  const temporary = `${path}.tmp`;
  await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  signal.throwIfAborted();
  // Once submitted, the rename can finish during shutdown.
  await rename(temporary, path);
}

async function loadedBuild(page, revision) {
  if (page.isClosed() || !/^https?:/.test(page.url())) return null;
  return build(revision() ?? await page.evaluate(() =>
    document.querySelector('meta[name="snack-revision"]')?.getAttribute('content')));
}

async function withFreshPage(state, events, use) {
  const context = await state.browser.newContext();
  try {
    const page = await context.newPage();
    return await use(page, watch(page, events));
  } finally {
    await context.close();
  }
}

async function load(page, url) {
  const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 15_000 });
  if (!response?.ok()) throw new Error(`App load returned HTTP ${response?.status() ?? 'unknown'}`);
}

async function liveBuild(state) {
  if (state.revisionUrl) {
    const response = await fetch(state.revisionUrl, { cache: 'no-store', signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Revision URL returned HTTP ${response.status}`);
    return build(await response.text());
  }
  return withFreshPage(state, [], async (page, document) => {
    await load(page, state.url);
    return loadedBuild(page, document.read);
  });
}

export async function doctor(state) {
  const errors = [];
  async function read(label, operation) {
    try { return await operation(); }
    catch (error) { errors.push(`${label}: ${message(error)}`); return null; }
  }
  const liveRevision = await read('Live build', () => liveBuild(state));
  const loadedRevision = await read('Loaded build', () => loadedBuild(state.page, state.revisionOf));
  const status = !loadedRevision || !liveRevision ? 'missing' : loadedRevision === liveRevision ? 'ready' : 'stale';
  const lastProof = await read('Last proof', async () => {
    const path = join(state.dir, 'evidence', 'latest-proof.json');
    const ref = await readJson(path).catch(error => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!ref) return null;
    const { mode, revision, verdict } = await readJson(ref.receipt);
    if (mode !== 'prove' || !build(revision) || !verdicts.includes(verdict)) throw new Error('Invalid proof receipt');
    const current = status === 'ready' && revision === liveRevision && verdict !== 'unverified';
    return { receipt: ref.receipt, revision, verdict, current };
  });
  return { ok: status === 'ready', status, loadedRevision, liveRevision, lastProof, errors };
}

function jsonSnapshot(value) {
  const result = JSON.parse(JSON.stringify(value));
  if (!isDeepStrictEqual(value, result)) throw new Error('Value cannot be represented exactly as JSON');
  return result;
}

function nonempty(value) {
  if (Array.isArray(value)) return value.length > 0;
  if (value === null) return false;
  if (typeof value === 'object') return Object.keys(value).length > 0;
  return typeof value !== 'string' || Boolean(value.trim());
}

function recordCheck(checks, issues) {
  function snapshot(value) {
    try { return jsonSnapshot(value); }
    catch (error) {
      issues.push(`Check value: ${message(error)}`);
      return { unserializable: inspect(value, { customInspect: false }) };
    }
  }
  return (name, actual, expected, hint) => {
    const pass = isDeepStrictEqual(actual, expected);
    if (typeof name !== 'string' || !name.trim()) issues.push('Check name must be a nonempty string');
    checks.push({ name: snapshot(name), actual: snapshot(actual), expected: snapshot(expected), pass,
      ...(hint === undefined ? {} : { hint: snapshot(hint) }) });
    return pass;
  };
}

function watchChanges(page, document, expected) {
  let documents = 0;
  let needsMeta = false;
  let missedMeta = false;
  let wrong;
  document.onCommit = (url, id) => {
    documents++;
    if (!/^https?:/.test(url)) wrong = url;
    missedMeta ||= needsMeta;
    needsMeta = id === null;
    if (!needsMeta && build(id) !== expected) wrong = id;
  };
  page.on('domcontentloaded', async () => {
    if (!needsMeta) return;
    const count = documents;
    const id = await loadedBuild(page, document.read).catch(() => null);
    if (documents === count && id) {
      needsMeta = false;
      if (id !== expected) wrong = id;
    }
  });
  return async revisions => {
    const count = documents;
    revisions.after = await loadedBuild(page, document.read);
    if (documents !== count) throw new Error('Document changed while reading its revision');
    if (wrong !== undefined) throw new Error(`Visited a document with unexpected revision ${JSON.stringify(wrong)}`);
    if (missedMeta) throw new Error('Could not verify an intervening document from its revision header or meta tag');
  };
}

async function run(state, { module, revision, proofPath }, mode) {
  const root = join(state.dir, 'evidence');
  await mkdir(root, { recursive: true, mode: 0o700 });
  const artifactDir = await mkdtemp(join(root, `${mode}-`));
  const receipt = join(artifactDir, 'receipt.json');
  const startedAt = new Date().toISOString();
  const events = [];
  const issues = [];
  const revisions = { before: null, after: null, live: null };
  const checks = [];
  let evidence = null;
  let judgment = null;
  let screenshot = null;
  let outcome;

  async function attempt(label, operation) {
    try { await operation(); }
    catch (error) { issues.push(`${label}: ${message(error)}`); }
  }

  await attempt('Browser', () => withFreshPage(state, events, async (page, document) => {
    let after;
    await attempt('Verifier', async () => {
      await load(page, state.url);
      revisions.before = await loadedBuild(page, document.read);
      if (!revisions.before || revisions.before !== revision) throw new Error(`Expected ${JSON.stringify(revision)} before verification, got ${JSON.stringify(revisions.before)}`);
      after = watchChanges(page, document, revision);
      if (mode === 'prove') {
        const check = recordCheck(checks, issues);
        if (['.yaml', '.yml'].includes(extname(module).toLowerCase())) {
          await proveYaml({ page, check, path: module });
        } else {
          const verifier = await import(pathToFileURL(module).href);
          await verifier.prove({ page, check, artifactDir });
        }
        if (!checks.length) throw new Error('No checks recorded');
        const failed = checks.filter(check => !check.pass).length;
        outcome = { verdict: failed ? 'fail' : 'pass', reason: `${checks.length - failed} of ${checks.length} checks passed` };
      } else {
        const verifier = await import(pathToFileURL(module).href);
        evidence = jsonSnapshot(await verifier.collect({ page, artifactDir }));
        if (!nonempty(evidence)) throw new Error('No evidence collected');
        judgment = jsonSnapshot(await verifier.judge({ evidence: structuredClone(evidence), revision }));
        if (!verdicts.includes(judgment?.verdict) || typeof judgment.reason !== 'string') throw new Error('Invalid judge verdict');
        outcome = judgment;
      }
    });
    await attempt('Screenshot', async () => {
      const path = join(artifactDir, 'screenshot.png');
      await page.screenshot({ path, timeout: 15_000 });
      screenshot = path;
    });
    await attempt('Live build', async () => { revisions.live = await liveBuild(state); });
    await attempt('Loaded build', async () => {
      if (after) await after(revisions);
      else revisions.after = await loadedBuild(page, document.read);
    });
  }));
  if (screenshot) {
    const image = await stat(screenshot).catch(() => null);
    if (!image?.isFile() || !image.size) {
      issues.push('Screenshot is missing or empty');
      screenshot = null;
    }
  }

  for (const when of ['after', 'live']) {
    if (!revisions[when] || revisions[when] !== revision) issues.push(`Expected ${JSON.stringify(revision)} (${when}), got ${JSON.stringify(revisions[when])}`);
  }
  const verdict = issues.length || !outcome ? 'unverified' : outcome.verdict;
  const reason = issues.length ? issues.join('; ') : outcome?.reason ?? 'No verifier result';
  const result = { verdict, receipt, reason, artifactDir, screenshot };
  await atomicJson(receipt, {
    ...result, mode, module, revision, revisions, startedAt, finishedAt: new Date().toISOString(), events,
    ...(proofPath === undefined ? {} : { proofPath }),
    ...(mode === 'prove' ? { checks } : { evidence, judgment }),
  }, state.signal);
  if (mode === 'prove') await atomicJson(join(root, 'latest-proof.json'), { receipt }, state.signal);
  return result;
}

export async function prove(state, options) { return run(state, options, 'prove'); }
export async function judge(state, options) { return run(state, options, 'judge'); }
