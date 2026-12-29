import { execFile } from 'node:child_process';
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const initUsage = 'Usage: snack init';

const skill = `---
name: snack-verify
description: Reproduce bugs and check fixes using repository checks and Snack evidence. Use when asked to verify a bug, a fix, or a claimed behavior across builds.
---

# Verify with Snack

1. Identify the requirement and select an existing repository check that exercises it. Use the repository's documented setup and check how it identifies the build under test.
2. Run the check against the broken build and the fixed build. Verify the revision or build identity actually tested for each run; do not rely only on a supplied label. Use \`snack help\` for current command syntax.
3. Compare the results with the requirement. A failed assertion is a failure; a check that cannot run, finish, or establish the tested revision is unverified, not a pass.
4. Inspect evidence before sharing it. Remove secrets and sensitive data, then share the checked, sanitized receipt and artifact paths along with the tested revisions, results, and any unverified behavior.
`;

export async function initCommand(args) {
  if (args.length) throw new Error(initUsage);

  let root;
  try {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--show-toplevel']);
    root = stdout.replace(/\r?\n$/, '');
  } catch (error) {
    if (error.code === 128 && /not a git repository/i.test(error.stderr || '')) {
      throw new Error('snack init requires a Git worktree root');
    }
    throw error;
  }

  const destination = join(root, '.agents', 'skills', 'snack-verify');
  await mkdir(destination, { recursive: true });
  const staging = await mkdtemp(join(destination, '.snack-init-'));
  try {
    const staged = join(staging, 'SKILL.md');
    await writeFile(staged, skill, { flag: 'wx' });
    try {
      await link(staged, join(destination, 'SKILL.md'));
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  } finally {
    await rm(staging, { recursive: true });
  }
  console.log(`Skill available at ${join(destination, 'SKILL.md')}`);
  return 0;
}
