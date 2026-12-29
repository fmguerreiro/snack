import { spawnSync } from 'node:child_process';
import { chmod, cp, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const output = resolve(process.argv[2] ?? 'dist');
if (process.argv.length > 3) throw new Error('Usage: npm run package:standalone -- [outputDir]');
if (!['darwin', 'linux'].includes(process.platform) || !['arm64', 'x64'].includes(process.arch)) {
  throw new Error(`Unsupported platform: ${process.platform}-${process.arch}`);
}
const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const scratch = await mkdtemp(join(tmpdir(), 'snack-package-'));
const bundle = join(scratch, 'snack');
const app = join(bundle, 'app');

try {
  await mkdir(join(bundle, 'runtime'), { recursive: true });
  await mkdir(app);
  for (const name of await readdir(root)) {
    if (name.endsWith('.mjs')) await cp(join(root, name), join(app, name));
  }
  await cp(join(root, 'package.json'), join(app, 'package.json'));
  await cp(join(root, 'package-lock.json'), join(app, 'package-lock.json'));
  await cp(join(root, 'LICENSE'), join(bundle, 'LICENSE'));
  const node = await realpath(process.execPath);
  await cp(node, join(bundle, 'runtime', 'node'));
  await chmod(join(bundle, 'runtime', 'node'), 0o755);
  const license = resolve(dirname(node), '..', 'LICENSE');
  try {
    await cp(license, join(bundle, 'runtime', 'LICENSE'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    throw new Error(`Node.js license not found at ${license}; use a supported official Node.js binary distribution.`);
  }

  const install = spawnSync('npm', ['ci', '--omit=dev', '--no-bin-links'], { cwd: app, stdio: 'inherit' });
  if (install.error) throw install.error;
  if (install.status !== 0) throw new Error(`npm ci --omit=dev failed with status ${install.status}`);

  await writeFile(join(bundle, 'snack'), `#!/bin/sh\nset -e\ncase "$0" in\n  */*) dir=\${0%/*} ;;\n  *) dir=. ;;\nesac\ndir=$(CDPATH= cd -- "$dir" && pwd)\nexec "$dir/runtime/node" "$dir/app/snack.mjs" "$@"\n`, { mode: 0o755 });
  await chmod(join(bundle, 'snack'), 0o755);
  await mkdir(output, { recursive: true });
  const archive = join(output, `snack-${manifest.version}-${process.platform}-${process.arch}.tar.gz`);
  const tar = spawnSync('tar', ['-czf', archive, '-C', scratch, 'snack'], { stdio: 'inherit' });
  if (tar.error) throw tar.error;
  if (tar.status !== 0) throw new Error(`tar failed with status ${tar.status}`);
  console.log(archive);
} finally {
  await rm(scratch, { recursive: true, force: true });
}
