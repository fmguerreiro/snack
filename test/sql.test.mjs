import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../snack.mjs', import.meta.url));

async function workspace(t) {
  const dir = await mkdtemp(join(tmpdir(), 'snack-sql-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function run(cwd, database, query, expected) {
  return new Promise((resolve) => {
    execFile(process.execPath, [cli, 'sql', database, '--query', query,
      '--expect-json', expected, '--check', 'database rows', '--revision', 'build-42', '--out', 'runs'],
    { cwd }, (error, stdout, stderr) => resolve({ code: error?.code ?? 0, stdout, stderr }));
  });
}

async function record(result) {
  const output = JSON.parse(result.stdout);
  const receipt = JSON.parse(await readFile(output.receipt, 'utf8'));
  assert.equal(receipt.verdict, output.verdict);
  return receipt;
}

function createDatabase(path) {
  const db = new DatabaseSync(path);
  try {
    db.exec("CREATE TABLE items (id INTEGER, name TEXT); INSERT INTO items VALUES (1, 'first'), (2, 'second');");
  } finally {
    db.close();
  }
}

test('compares real SQLite rows structurally and records pass and fail', async (t) => {
  const cwd = await workspace(t);
  const database = join(cwd, 'private.db');
  createDatabase(database);
  const query = "SELECT id, name FROM items WHERE name != 'missing;value' ORDER BY id; -- trailing comment";
  const pass = await run(cwd, database, query, '[{"name":"first","id":1},{"name":"second","id":2}]');
  assert.equal(pass.code, 0);
  const success = await record(pass);
  assert.equal(success.mode, 'sql');
  assert.equal(success.verdict, 'pass');
  assert.deepEqual(success.checks[0].actual, [{ id: 1, name: 'first' }, { id: 2, name: 'second' }]);
  assert.equal(success.checks[0].pass, true);
  assert.equal(JSON.stringify(success).includes(database), false);
  assert.equal(JSON.stringify(success).includes(query), false);

  const fail = await run(cwd, database, query, '[]');
  assert.equal(fail.code, 1);
  const mismatch = await record(fail);
  assert.equal(mismatch.verdict, 'fail');
  assert.equal(mismatch.checks[0].pass, false);
  assert.deepEqual(mismatch.checks[0].actual, success.checks[0].actual);
});

test('rejects writes, statement tails and inaccessible or invalid databases without changing rows', async (t) => {
  const cwd = await workspace(t);
  const database = join(cwd, 'private.db');
  createDatabase(database);
  for (const query of [
    "DELETE FROM items",
    "ATTACH DATABASE 'other.db' AS other",
    'SELECT * FROM items; DELETE FROM items',
    'WITH selected AS (SELECT * FROM items) DELETE FROM items',
    'SELECT * FROM missing_table',
  ]) {
    const result = await run(cwd, database, query, '[]');
    assert.equal(result.code, 2, query);
    const receipt = await record(result);
    assert.equal(receipt.verdict, 'unverified');
    assert.equal(receipt.mode, 'sql');
    assert.ok(receipt.reason);
    assert.equal(JSON.stringify(receipt).includes(query), false);
  }
  const missing = await run(cwd, join(cwd, 'missing.db'), 'SELECT 1', '[]');
  assert.equal(missing.code, 2);
  assert.equal((await record(missing)).verdict, 'unverified');
  await assert.rejects(stat(join(cwd, 'missing.db')), { code: 'ENOENT' });
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    assert.deepEqual(db.prepare('SELECT id, name FROM items ORDER BY id').all().map((row) => ({ ...row })),
      [{ id: 1, name: 'first' }, { id: 2, name: 'second' }]);
  } finally {
    db.close();
  }
});

test('rejects malformed expectations before opening a database or creating receipts', async (t) => {
  const cwd = await workspace(t);
  const database = join(cwd, 'missing.db');
  for (const expected of ['not json', '{}', '[1]', '[null]', '[{"x":1e400}]', '[{"id":9007199254740993}]']) {
    const result = await run(cwd, database, 'SELECT 1', expected);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /expect-json/);
  }
  await assert.rejects(stat(database), { code: 'ENOENT' });
  await assert.rejects(stat(join(cwd, 'runs')), { code: 'ENOENT' });
});

test('reports binary or unsafe integer results as unverified', async (t) => {
  const cwd = await workspace(t);
  const database = join(cwd, 'private.db');
  createDatabase(database);
  for (const query of ["SELECT x'00ff' AS value", 'SELECT 9223372036854775807 AS value',
    'SELECT CAST(9007199254740992 AS REAL) AS value']) {
    const result = await run(cwd, database, query, '[]');
    assert.equal(result.code, 2);
    assert.equal((await record(result)).verdict, 'unverified');
  }
});
