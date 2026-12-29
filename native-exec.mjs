import { createReadStream } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { captureCommand, runOptions, runSettings, saveRun } from './verification-run.mjs';

export const execUsage = 'Usage: snack exec --check <requirement> --revision <build> [--out <dir>] --expect-exit <0..255> [--expect-stdout <text>] [--expect-stderr <text>] -- <command> [args...]';

async function includesText(path, expected) {
  if (expected === '') return true;
  let overlap = '';
  for await (const chunk of createReadStream(path, { encoding: 'utf8' })) {
    const text = overlap + chunk;
    if (text.includes(expected)) return true;
    overlap = expected.length > 1 ? text.slice(-(expected.length - 1)) : '';
  }
  return false;
}

export async function execCommand(args) {
  const separator = args.indexOf('--');
  if (separator < 0 || !args[separator + 1]) throw new Error(execUsage);
  const { values } = parseArgs({
    args: args.slice(0, separator),
    options: {
      ...runOptions,
      'expect-exit': { type: 'string' },
      'expect-stdout': { type: 'string' },
      'expect-stderr': { type: 'string' },
    },
  });
  const settings = runSettings(values);
  const exit = values['expect-exit'];
  if (exit === undefined || !/^\d+$/.test(exit) || Number(exit) > 255) {
    throw new Error('--expect-exit must be an integer from 0 to 255');
  }
  const expectedExit = Number(exit);
  const command = args.slice(separator + 1);
  return saveRun(settings, async ({ directory, artifactDir }) => {
    const stdout = join(directory, 'stdout.log');
    const stderr = join(directory, 'stderr.log');
    const startedAt = new Date().toISOString();
    const result = await captureCommand(command, artifactDir, stdout, stderr);
    const finishedAt = new Date().toISOString();
    const evidence = { mode: 'exec', command, cwd: process.cwd(), startedAt, finishedAt, ...result, stdout, stderr };
    if (result.verifierExit === null) {
      return { ...evidence, verdict: 'unverified', checks: [], reason: result.error ?? `Command terminated by signal ${result.signal}` };
    }
    const checks = [{ name: 'exit', actual: result.verifierExit, expected: expectedExit, pass: result.verifierExit === expectedExit }];
    for (const [name, path] of [['stdout', stdout], ['stderr', stderr]]) {
      const expected = values[`expect-${name}`];
      if (expected !== undefined) {
        const actual = await includesText(path, expected);
        checks.push({ name, actual, expected, pass: actual });
      }
    }
    return { ...evidence, checks, verdict: checks.every(check => check.pass) ? 'pass' : 'fail' };
  });
}
