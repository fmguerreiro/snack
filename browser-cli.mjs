import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { doctor, judge, prove } from './browser-evidence.mjs';
import { request, serve } from './browser-session.mjs';

const exec = promisify(execFile);

async function stateDir(needsRoot) {
  const custom = process.env.SNACK_DIR && resolve(process.env.SNACK_DIR);
  const root = !custom || needsRoot ? await exec('git', ['rev-parse', '--show-toplevel']).then(
    ({ stdout }) => stdout.trimEnd(), () => null,
  ) : null;
  return { dir: custom || join(root || process.cwd(), '.snack', 'browser'), root };
}

const string = { type: 'string' };
const boolean = { type: 'boolean' };
const specs = {
  up: ['<url> [--headed|--headless] [--revision-url <url>] [-- <server> [args...]]', 1, 1,
    { headed: boolean, headless: boolean, 'revision-url': string }],
  down: ['', 0, 0],
  doctor: ['', 0, 0],
  goto: ['<url>', 1, 1],
  click: ['<selector>', 1, 1],
  fill: ['<selector> <value>', 2, 2],
  press: ['<selector> <key>', 2, 2],
  join: ['<field-selector> <value> <submit-selector>', 3, 3],
  reload: ['', 0, 0],
  reset: ['[--dry-run]', 0, 0, { 'dry-run': boolean }],
  snapshot: ['[selector]', 0, 1],
  storage: ['', 0, 0],
  console: ['[--errors]', 0, 0, { errors: boolean }],
  network: ['', 0, 0],
  screenshot: ['[path]', 0, 1],
  eval: ['<expression>', 1, 1],
  prove: ['<module|yaml> --revision <build>', 1, 1, { revision: string }],
  judge: ['<module> --revision <build>', 1, 1, { revision: string }],
};

function usage(name) {
  const spec = specs[name];
  if (!Object.hasOwn(specs, name)) throw new Error(`Unknown command: ${name}. See snack help.`);
  return `snack ${name}${spec[0] ? ` ${spec[0]}` : ''}`;
}

export function help(name) {
  return name ? `Usage: ${usage(name)}` : Object.keys(specs).map(usage).join('\n');
}

function httpURL(value, base) {
  const url = new URL(value, base);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('Use an HTTP or HTTPS URL without embedded credentials.');
  }
  return url.href;
}

const snapshot = async ({ page, revisionOf }, selector = 'body') => ({
  url: page.url(),
  title: await page.title(),
  revision: revisionOf() ?? await page.locator('meta[name="snack-revision"]').first().getAttribute('content', { timeout: 500 }).catch(() => null),
  aria: await page.locator(selector).ariaSnapshot(),
});

const storage = page => page.evaluate(() => ({
  origin: location.origin,
  localStorage: Object.fromEntries(Object.entries(localStorage)),
  sessionStorage: Object.fromEntries(Object.entries(sessionStorage)),
}));

async function reset(state, dryRun) {
  const before = await storage(state.page);
  if (dryRun) return { dryRun: true, wouldClear: before };
  await state.page.evaluate(() => { localStorage.clear(); sessionStorage.clear(); });
  await state.page.reload();
  return { cleared: before, ...await snapshot(state) };
}

async function screenshot({ dir, page }, path) {
  if (!path) {
    const folder = join(dir, 'screenshots');
    await mkdir(folder, { recursive: true, mode: 0o700 });
    path = join(folder, `${randomUUID()}.png`);
  }
  await page.screenshot({ path, type: 'png', fullPage: true });
  return { path };
}

async function act(state, { name, args: [first, second, third], options }) {
  const { page, events } = state;
  switch (name) {
    case 'doctor': return doctor(state);
    case 'goto': await page.goto(httpURL(first, page.url())); break;
    case 'click': await page.locator(first).click(); break;
    case 'fill': await page.locator(first).fill(second); break;
    case 'press': await page.locator(first).press(second); break;
    case 'join': await page.locator(first).fill(second); await page.locator(third).click(); break;
    case 'reload': await page.reload(); break;
    case 'reset': return reset(state, options['dry-run']);
    case 'snapshot': return snapshot(state, first);
    case 'storage': return storage(page);
    case 'console': return { entries: events.filter(e => {
      if (e.type === 'pageerror') return true;
      return options.errors ? e.type === 'console' && e.level === 'error' : e.type === 'console' || e.type === 'load';
    }).slice(-30) };
    case 'network': return { entries: events.filter(e => ['response', 'requestfailed', 'load'].includes(e.type)).slice(-40) };
    case 'screenshot': return screenshot(state, first);
    case 'eval': return { result: await page.evaluate(first) ?? null };
    case 'prove': return prove(state, { module: first, revision: options.revision, proofPath: options.proofPath });
    case 'judge': return judge(state, { module: first, revision: options.revision, proofPath: options.proofPath });
    default: throw new Error(`Unknown browser command: ${name}`);
  }
  return snapshot(state);
}

export async function browserCommand([name, ...argv]) {
  const syntax = usage(name);
  const [, minimum, maximum, options] = specs[name];
  const delimiter = name === 'up' ? argv.indexOf('--') : -1;
  const command = delimiter < 0 ? [] : argv.splice(delimiter).slice(1);
  const { values, positionals } = parseArgs({ args: argv, options, allowPositionals: true });
  if (positionals.length < minimum || positionals.length > maximum || (delimiter >= 0 && !command[0])) {
    throw new Error(`Usage: ${syntax}`);
  }
  const { dir, root } = await stateDir(name === 'prove' || name === 'judge');
  if (name === 'up') {
    if (values.headed && values.headless) throw new Error('Choose --headed or --headless, not both.');
    const url = httpURL(positionals[0]);
    const revisionUrl = values['revision-url'] === undefined ? undefined : httpURL(values['revision-url'], url);
    await serve({ dir, url, revisionUrl, headless: !values.headed, command }, act);
    return 0;
  }
  if (name === 'screenshot' && positionals[0]) positionals[0] = resolve(positionals[0]);
  if (name === 'prove' || name === 'judge') {
    if (!values.revision?.trim()) throw new Error(`Usage: ${syntax}`);
    positionals[0] = resolve(positionals[0]);
    const path = root && relative(root, positionals[0]);
    if (path && path !== '..' && !path.startsWith(`..${sep}`) && !isAbsolute(path)) values.proofPath = path;
  }
  const result = await request(dir, { name, args: positionals, options: values }).catch(error => {
    if (name !== 'doctor') throw error;
    return { ok: false, session: 'unavailable', error: error.message };
  });
  console.log(JSON.stringify(result));
  if (name === 'doctor') return result.ok ? 0 : 1;
  if (name === 'prove' || name === 'judge') return result.verdict === 'pass' ? 0 : result.verdict === 'fail' ? 1 : 2;
  return 0;
}
