import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const cli = fileURLToPath(new URL('../snack.mjs', import.meta.url));

async function workspace(t) {
  const root = await mkdtemp(join(tmpdir(), 'snack-init-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

function init(cwd, ...args) {
  return execFileAsync(process.execPath, [cli, 'init', ...args], { cwd });
}

test('installs the complete skill at the Git worktree root from a subdirectory', async (t) => {
  const root = await workspace(t);
  await execFileAsync('git', ['init', '-q'], { cwd: root });
  const subdirectory = join(root, 'nested', 'deeper');
  await mkdir(subdirectory, { recursive: true });

  await init(subdirectory);

  const skillDir = join(root, '.agents', 'skills', 'snack-verify');
  const skill = await readFile(join(skillDir, 'SKILL.md'), 'utf8');
  assert.match(skill, /^---\nname: snack-verify\ndescription: .+\n---\n/);
  assert.match(skill, /existing repository check/);
  assert.match(skill, /broken build and the fixed build/);
  assert.match(skill, /revision or build identity/);
  assert.match(skill, /unverified, not a pass/);
  assert.match(skill, /sanitized receipt and artifact paths/);
  assert.match(skill, /snack help/);
  assert.deepEqual(await readdir(skillDir), ['SKILL.md']);
  assert.deepEqual((await readdir(root)).sort(), ['.agents', '.git', 'nested']);
  assert.deepEqual(await readdir(subdirectory), []);
});

test('concurrent and repeated initialization never replaces an existing skill', async (t) => {
  const root = await workspace(t);
  await execFileAsync('git', ['init', '-q'], { cwd: root });
  await Promise.all(Array.from({ length: 8 }, () => init(root)));

  const skillDir = join(root, '.agents', 'skills', 'snack-verify');
  const path = join(skillDir, 'SKILL.md');
  const installed = await readFile(path, 'utf8');
  assert.match(installed, /^---\nname: snack-verify\n/);
  assert.deepEqual(await readdir(skillDir), ['SKILL.md']);

  const customized = 'Existing custom skill; do not overwrite.\n';
  await writeFile(path, customized);
  await Promise.all(Array.from({ length: 8 }, () => init(root)));
  await init(root);
  assert.equal(await readFile(path, 'utf8'), customized);
  assert.deepEqual(await readdir(skillDir), ['SKILL.md']);
});

test('reports a missing Git worktree and rejects extra arguments', async (t) => {
  const root = await workspace(t);
  await assert.rejects(init(root), (error) => {
    assert.match(error.stderr, /Git worktree root/);
    return true;
  });
  assert.deepEqual(await readdir(root), []);

  await execFileAsync('git', ['init', '-q'], { cwd: root });
  await assert.rejects(init(root, 'unexpected'), (error) => {
    assert.match(error.stderr, /Usage: snack init/);
    return true;
  });
  assert.deepEqual(await readdir(root), ['.git']);
});
