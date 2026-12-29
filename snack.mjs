#!/usr/bin/env node
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { captureCommand, runOptions, runSettings, saveRun } from './verification-run.mjs';

const runUsage = 'Usage: snack run --check <requirement> --revision <build> [--out <dir>] -- <verifier> [args...]';
const native = {
  http: ['./native-http.mjs', 'httpUsage', 'httpCommand'],
  sql: ['./native-sql.mjs', 'sqlUsage', 'sqlCommand'],
  exec: ['./native-exec.mjs', 'execUsage', 'execCommand'],
  init: ['./agent-init.mjs', 'initUsage', 'initCommand'],
  report: ['./receipt-view.mjs', 'reportUsage', 'reportCommand'],
  diff: ['./receipt-view.mjs', 'diffUsage', 'diffCommand'],
  'install-browser': ['./install-browser.mjs', 'installBrowserUsage', 'installBrowserCommand'],
};

async function help(name) {
  if (name === 'run') return runUsage;
  if (name && Object.hasOwn(native, name)) {
    const [path, usage] = native[name];
    return (await import(path))[usage];
  }
  const { help: browserHelp } = await import('./browser-cli.mjs');
  if (name) return browserHelp(name);
  const nativeHelp = await Promise.all(Object.keys(native).map(command => help(command)));
  return `Usage: snack <command>\n\n${[runUsage, ...nativeHelp].map(line => line.replace('Usage: ', '')).join('\n')}\n${browserHelp()}\nsnack help [command]`;
}

async function run(args) {
  const separator = args.indexOf('--');
  if (separator < 0 || !args[separator + 1]) throw new Error(runUsage);
  const { values } = parseArgs({ args: args.slice(0, separator), options: runOptions });
  const settings = runSettings(values);
  const command = args.slice(separator + 1);
  return saveRun(settings, async ({ directory, artifactDir }) => {
    const stdout = join(directory, 'stdout.log');
    const stderr = join(directory, 'stderr.log');
    const cwd = process.cwd();
    const startedAt = new Date().toISOString();
    const result = await captureCommand(command, artifactDir, stdout, stderr);
    const finishedAt = new Date().toISOString();
    const verdict = result.verifierExit === 0 ? 'pass' : result.verifierExit === 1 ? 'fail' : 'unverified';
    return { command, cwd, startedAt, finishedAt, ...result, verdict, stdout, stderr };
  });
}

const argv = process.argv.slice(2);
try {
  const [command, arg, ...rest] = argv;
  if (!command) throw new Error('Usage: snack help');
  if (command === 'help' && rest.length === 0) console.log(await help(arg));
  else if (['--help', '-h'].includes(command) && argv.length === 1) console.log(await help());
  else if (['--help', '-h'].includes(arg) && rest.length === 0) console.log(await help(command));
  else if (command === 'run') process.exitCode = await run(argv.slice(1));
  else if (Object.hasOwn(native, command)) {
    const [path, , entry] = native[command];
    process.exitCode = await (await import(path))[entry](argv.slice(1));
  } else {
    const { browserCommand } = await import('./browser-cli.mjs');
    process.exitCode = await browserCommand(argv);
  }
} catch (error) {
  if (!argv.length || argv[0] === 'run') console.error(`snack: ${error.message}`);
  else console.error(JSON.stringify({ ok: false, error: error.message, next: 'Run snack help or snack doctor.' }));
  process.exitCode = 2;
}
