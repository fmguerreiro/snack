import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, open, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

export function isSafeAssertionNumber(value) {
  return Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value));
}

function decimalValue(source) {
  const [mantissa, power = '0'] = source.toLowerCase().split('e');
  const sign = mantissa.startsWith('-') ? '-' : '';
  const [whole, fraction = ''] = mantissa.slice(sign.length).split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  const coefficient = digits.replace(/0+$/, '');
  return coefficient ? `${sign}${coefficient}e${Number(power) + digits.length - coefficient.length - fraction.length}` : `${sign}0`;
}

export function parseAssertionJson(text) {
  return JSON.parse(text, (_, value, context) => {
    if (typeof value === 'number') {
      const printed = Object.is(value, -0) ? '-0' : String(value);
      if (!isSafeAssertionNumber(value) ||
          (context.source !== printed && decimalValue(context.source) !== decimalValue(printed))) {
        throw new RangeError('JSON numbers must be finite, retain their precision, and use safe integers');
      }
    }
    return value;
  });
}

export const runOptions = {
  check: { type: 'string' },
  revision: { type: 'string' },
  out: { type: 'string', default: '.snack/runs' },
};

export function runSettings(values) {
  const { check, revision, out = '.snack/runs' } = values;
  for (const [name, value] of Object.entries({ check, revision, out })) {
    if (!value?.trim()) throw new Error(`--${name} must not be blank`);
  }
  return { check, revision, out };
}

export async function captureCommand(command, artifactDir, stdout, stderr) {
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

export async function saveRun({ check, revision, out }, perform) {
  const root = resolve(out);
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(join(root, 'run-'));
  const artifactDir = join(directory, 'artifacts');
  await mkdir(artifactDir);
  const evidence = await perform({ directory, artifactDir });
  const { verdict } = evidence;
  const exits = { pass: 0, fail: 1, unverified: 2 };
  if (!Object.hasOwn(exits, verdict)) throw new Error(`Invalid verdict: ${verdict}`);
  const receipt = join(directory, 'receipt.json');
  const temporary = join(directory, 'receipt.tmp');
  const record = { check, revision, ...evidence, artifactDir };
  await writeFile(temporary, `${JSON.stringify(record, null, 2)}\n`, { flag: 'wx' });
  await rename(temporary, receipt);
  console.log(JSON.stringify({ verdict, receipt }));
  return exits[verdict];
}
