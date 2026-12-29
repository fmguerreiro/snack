import { readFile } from 'node:fs/promises';
import { isAbsolute, win32 } from 'node:path';
import { isDeepStrictEqual } from 'node:util';

export const reportUsage = 'Usage: snack report <receipt>';
export const diffUsage = 'Usage: snack diff <before> <after>';

const verdicts = ['pass', 'fail', 'unverified'];
const text = value => typeof value === 'string' && value.trim().length > 0;
const shown = value => JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const owns = (object, key) => Object.hasOwn(object, key);

function invalid(message) { throw new Error(message); }

function parseReceipt(record) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) invalid('receipt must be an object');
  if (!text(record.revision) || !verdicts.includes(record.verdict) || !text(record.artifactDir)) invalid('missing or invalid revision, verdict, or artifact directory');
  if (record.reason !== undefined && typeof record.reason !== 'string') invalid('invalid reason');
  let kind;
  let identity;
  if (record.mode === undefined) {
    kind = 'legacy';
    if (!text(record.check) || !Array.isArray(record.command) || !text(record.command[0]) || !record.command.every(arg => typeof arg === 'string') ||
        !(record.verifierExit === null || Number.isInteger(record.verifierExit)) ||
        !(record.signal === null || text(record.signal)) || !text(record.stdout) || !text(record.stderr)) invalid('invalid legacy receipt');
    const verdict = record.verifierExit === 0 ? 'pass' : record.verifierExit === 1 ? 'fail' : 'unverified';
    if (record.verdict !== verdict) invalid('legacy verdict does not match verifier exit');
    identity = [record.check, record.command];
  } else if (['prove', 'judge'].includes(record.mode)) {
    kind = 'browser';
    if (!text(record.module) || !(record.screenshot === null || text(record.screenshot))) invalid('invalid browser receipt');
    if (record.proofPath !== undefined && (!text(record.proofPath) || isAbsolute(record.proofPath) ||
        win32.isAbsolute(record.proofPath) || record.proofPath.split(/[\\/]/).some(part => part === '..'))) invalid('invalid proof file');
    identity = [record.mode, record.proofPath ?? record.module];
    if (record.mode === 'judge' && record.verdict !== 'unverified' &&
        (!record.judgment || record.judgment.verdict !== record.verdict || typeof record.judgment.reason !== 'string')) invalid('invalid judgment');
  } else if (['http', 'sql', 'exec'].includes(record.mode)) {
    kind = 'native';
    if (!text(record.check)) invalid('invalid check identity');
    identity = [record.mode, record.check];
  } else invalid('unknown receipt mode');

  const requiresChecks = kind === 'native' || (kind === 'browser' && record.mode === 'prove');
  if (requiresChecks && !Array.isArray(record.checks)) invalid('missing checks');
  if (record.checks !== undefined && !Array.isArray(record.checks)) invalid('invalid checks');
  const checks = (record.checks ?? []).filter(check => {
    const valid = check && typeof check === 'object' && !Array.isArray(check) && text(check.name) &&
      owns(check, 'actual') && owns(check, 'expected') && typeof check.pass === 'boolean';
    if (!valid && !(kind === 'browser' && record.mode === 'prove' && record.verdict === 'unverified')) invalid('invalid assertion');
    return valid;
  });
  if (requiresChecks && record.verdict !== 'unverified') {
    if (!checks.length || (record.verdict === 'pass') !== checks.every(check => check.pass)) invalid('verdict does not match assertions');
  }
  return { record, kind, identity, checks };
}

async function load(path) {
  try { return parseReceipt(JSON.parse(await readFile(path, 'utf8'))); }
  catch (error) { throw new Error(`${shown(path)}: ${shown(error.message)}`); }
}

function renderReceipt({ record, kind, checks }) {
  const lines = [
    `Revision: ${shown(record.revision)}`,
    `Mode: ${shown(kind === 'legacy' ? 'run' : record.mode)}`,
    kind === 'browser' ? `Proof file: ${shown(record.module)}` : `Check: ${shown(record.check)}`,
    `Verdict: ${shown(record.verdict)}`,
  ];
  if (record.reason !== undefined) lines.push(`Reason: ${shown(record.reason)}`);
  if (kind === 'legacy' && typeof record.error === 'string' && record.error !== record.reason) lines.push(`Reason: ${shown(record.error)}`);
  if (kind === 'browser' && record.judgment?.reason !== undefined && record.judgment.reason !== record.reason) lines.push(`Judgment reason: ${shown(record.judgment.reason)}`);
  for (const check of checks.filter(check => !check.pass)) {
    lines.push(`Failed ${shown(check.name)}: actual ${shown(check.actual)}, expected ${shown(check.expected)}`);
  }
  lines.push(`Artifacts: ${shown(record.artifactDir)}`);
  if (kind === 'legacy' || record.mode === 'exec') {
    if (text(record.stdout)) lines.push(`Stdout: ${shown(record.stdout)}`);
    if (text(record.stderr)) lines.push(`Stderr: ${shown(record.stderr)}`);
  }
  if (kind === 'browser' && record.screenshot) lines.push(`Screenshot: ${shown(record.screenshot)}`);
  return lines.join('\n');
}

function indexed(checks) {
  const occurrences = new Map();
  return new Map(checks.map(check => {
    const occurrence = (occurrences.get(check.name) ?? 0) + 1;
    occurrences.set(check.name, occurrence);
    return [JSON.stringify([check.name, occurrence]), { ...check, occurrence }];
  }));
}

export async function reportCommand(args) {
  if (args.length !== 1 || args[0].startsWith('-')) throw new Error(reportUsage);
  try { console.log(renderReceipt(await load(args[0]))); return 0; }
  catch (error) { console.error(`snack report: ${error.message}`); return 2; }
}

export async function diffCommand(args) {
  if (args.length !== 2 || args.some(arg => arg.startsWith('-'))) throw new Error(diffUsage);
  const results = await Promise.allSettled(args.map(load));
  const problems = results.flatMap((result, index) => result.status === 'rejected' ? [`${index ? 'After' : 'Before'}: ${result.reason.message}`] : []);
  if (problems.length) { console.error(`snack diff: ${problems.join('; ')}`); return 2; }
  const [before, after] = results.map(result => result.value);
  const lines = [
    `Verdict: ${shown(before.record.verdict)} -> ${shown(after.record.verdict)}`,
    `Revision: ${shown(before.record.revision)} -> ${shown(after.record.revision)}`,
  ];
  if (before.record.verdict === 'unverified' || after.record.verdict === 'unverified') problems.push('unverified receipt');
  const compareModules = before.kind === 'browser' && after.kind === 'browser' &&
    (before.record.proofPath === undefined || after.record.proofPath === undefined);
  const beforeIdentity = compareModules ? [before.record.mode, before.record.module] : before.identity;
  const afterIdentity = compareModules ? [after.record.mode, after.record.module] : after.identity;
  if (before.kind !== after.kind || !isDeepStrictEqual(beforeIdentity, afterIdentity)) problems.push('different check identity');
  const left = indexed(before.checks);
  const right = indexed(after.checks);
  for (const key of new Set([...left.keys(), ...right.keys()])) {
    const a = left.get(key);
    const b = right.get(key);
    const check = a ?? b;
    const label = `Assertion ${shown(check.name)} #${check.occurrence}`;
    if (!a || !b) {
      lines.push(`${label}: ${a ? 'removed' : 'added'}`);
      problems.push('assertions changed');
      continue;
    }
    const changes = [];
    if (!isDeepStrictEqual(a.actual, b.actual)) changes.push(`actual ${shown(a.actual)} -> ${shown(b.actual)}`);
    if (!isDeepStrictEqual(a.expected, b.expected)) {
      changes.push(`expected ${shown(a.expected)} -> ${shown(b.expected)}`);
      problems.push('assertion expectations changed');
    }
    if (a.pass !== b.pass) changes.push(`pass ${a.pass} -> ${b.pass}`);
    if (changes.length) lines.push(`${label}: ${changes.join(', ')}`);
  }
  if (problems.length) lines.push(`Incomparable: ${[...new Set(problems)].join('; ')}`);
  console.log(lines.join('\n'));
  return problems.length ? 2 : 0;
}
