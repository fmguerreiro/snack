#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, open, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const usage = 'Usage: snack run --check <requirement> --revision <build> [--out <dir>] -- <verifier> [args...]';
const exits = { pass: 0, fail: 1, unverified: 2 };

function parse(argv) {
  const separator = argv.indexOf('--');
  if (argv[0] !== 'run' || separator < 0 || !argv[separator + 1]) throw new Error(usage);
  const { values } = parseArgs({
    args: argv.slice(1, separator),
    options: {
      check: { type: 'string' },
      revision: { type: 'string' },
      out: { type: 'string', default: '.snack/runs' },
    },
  });
  for (const name of ['check', 'revision', 'out']) {
    if (!values[name]?.trim()) throw new Error(`--${name} must not be blank`);
  }
  return { ...values, command: argv.slice(separator + 1) };
}

async function runVerifier({ command, artifactDir, stdout, stderr }) {
  const output = await open(stdout, 'wx');
  try {
    const errors = await open(stderr, 'wx');
    try {
      const child = spawn(command[0], command.slice(1), {
        env: { ...process.env, SNACK_ARTIFACT_DIR: artifactDir },
        stdio: ['ignore', output.fd, errors.fd],
      });
      const [verifierExit, signal] = await once(child, 'close');
      return { verifierExit, signal };
    } catch (error) {
      return { verifierExit: null, signal: null, error: error.message };
    } finally {
      await errors.close();
    }
  } finally {
    await output.close();
  }
}

async function run({ check, revision, out, command }) {
  const cwd = process.cwd();
  const root = resolve(out);
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'run-'));
  const artifactDir = join(directory, 'artifacts');
  await mkdir(artifactDir);

  const stdout = join(directory, 'stdout.log');
  const stderr = join(directory, 'stderr.log');
  const startedAt = new Date().toISOString();
  const result = await runVerifier({ command, artifactDir, stdout, stderr });
  const finishedAt = new Date().toISOString();
  const verdict = result.verifierExit === 0 ? 'pass' : result.verifierExit === 1 ? 'fail' : 'unverified';
  const receipt = join(directory, 'receipt.json');
  const temporary = join(directory, 'receipt.tmp');
  const record = { check, revision, command, cwd, startedAt, finishedAt, ...result, verdict, stdout, stderr, artifactDir };
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
  await rename(temporary, receipt);
  console.log(JSON.stringify({ verdict, receipt }));
  return exits[verdict];
}

const argv = process.argv.slice(2);
try {
  const [command, arg, ...rest] = argv;
  if (!command) throw new Error('Usage: snack help');
  if (command === 'run' && !(['--help', '-h'].includes(arg) && rest.length === 0)) {
    process.exitCode = await run(parse(argv));
  } else {
    const { browserCommand, help } = await import('./browser-cli.mjs');
    if (command === 'help' && rest.length === 0) console.log(help(arg, usage));
    else if (['--help', '-h'].includes(command) && argv.length === 1) console.log(help(undefined, usage));
    else if (['--help', '-h'].includes(arg) && rest.length === 0) console.log(help(command, usage));
    else process.exitCode = await browserCommand(argv);
  }
} catch (error) {
  if (!argv.length || argv[0] === 'run') console.error(`snack: ${error.message}`);
  else console.error(JSON.stringify({ ok: false, error: error.message, next: 'Run snack help or snack doctor.' }));
  process.exitCode = exits.unverified;
}
