import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const installBrowserUsage = 'Usage: snack install-browser [--with-deps]';

export async function installBrowser(args) {
  const { values } = parseArgs({
    args,
    options: { 'with-deps': { type: 'boolean', default: false } },
  });
  const cli = fileURLToPath(new URL('./cli.js', import.meta.resolve('playwright/package.json')));
  const child = spawn(process.execPath, [cli, 'install', ...(values['with-deps'] ? ['--with-deps'] : []), 'chromium'], {
    stdio: 'inherit',
  });
  return await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', code => resolve(code === 0 ? 0 : 2));
  });
}

export const installBrowserCommand = installBrowser;
