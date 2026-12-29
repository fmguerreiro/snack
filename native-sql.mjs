import { isDeepStrictEqual, parseArgs } from 'node:util';
import { isSafeAssertionNumber, parseAssertionJson, runOptions, runSettings, saveRun } from './verification-run.mjs';

export const sqlUsage = 'Usage: snack sql <database> --query <sql> --expect-json <rows> --check <name> --revision <id> [--out <dir>]';

// Only a single statement is allowed: SQLite's prepare() silently ignores its tail.
// Quoted strings and identifiers and SQL comments may themselves contain semicolons.
function isSingleReadQuery(sql) {
  if (sql.includes('\0')) return false;
  let first = '';
  let ended = false;
  for (let i = 0; i < sql.length;) {
    const c = sql[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '-' && sql[i + 1] === '-') {
      i += 2;
      while (i < sql.length && sql[i] !== '\n' && sql[i] !== '\r') i++;
      continue;
    }
    if (c === '/' && sql[i + 1] === '*') {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0) return false;
      i = end + 2;
      continue;
    }
    if (ended) return false;
    if (c === ';') { ended = true; i++; continue; }
    if (!first) {
      const match = /^[a-zA-Z]+/.exec(sql.slice(i));
      if (!match || !/^(select|with)$/i.test(match[0])) return false;
      first = match[0];
      i += match[0].length;
      continue;
    }
    if (c === "'" || c === '"' || c === '`' || c === '[') {
      const end = c === '[' ? ']' : c;
      i++;
      let closed = false;
      while (i < sql.length) {
        if (sql[i++] === end) {
          if (c !== '[' && sql[i] === end) { i++; continue; }
          closed = true;
          break;
        }
      }
      if (!closed) return false;
      continue;
    }
    i++;
  }
  return Boolean(first);
}

function jsonValue(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return isSafeAssertionNumber(value);
  if (Array.isArray(value)) return value.every(jsonValue);
  if (typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return false;
  return Object.values(value).every(jsonValue);
}

function expectedRows(text) {
  let rows;
  try {
    rows = parseAssertionJson(text);
  } catch (error) {
    throw new Error(`--expect-json: ${error instanceof SyntaxError ? 'must be a JSON array of row objects' : error.message}`);
  }
  if (!Array.isArray(rows) || !rows.every((row) => row !== null && !Array.isArray(row) &&
    typeof row === 'object' && jsonValue(row))) {
    throw new Error('--expect-json must be a JSON array of row objects');
  }
  return rows;
}

export async function sqlCommand(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { ...runOptions, query: { type: 'string' }, 'expect-json': { type: 'string' } },
  });
  if (positionals.length !== 1 || !positionals[0] || values.query === undefined ||
      values['expect-json'] === undefined) throw new Error(sqlUsage);
  const expected = expectedRows(values['expect-json']);
  const settings = runSettings(values);
  return saveRun(settings, async () => {
    const checks = [];
    let db;
    try {
      if (!isSingleReadQuery(values.query)) {
        return { mode: 'sql', checks, verdict: 'unverified', reason: 'Query must contain one read-only SELECT or WITH statement' };
      }
      const { DatabaseSync } = await import('node:sqlite');
      db = new DatabaseSync(positionals[0], { readOnly: true, allowExtension: false });
      db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF;');
      const rows = db.prepare(values.query).all().map((row) => Object.fromEntries(Object.entries(row)));
      // SQLite binary and integers outside JSON's safe range are not coerced: they
      // cannot be compared to JSON without losing information, so are unverified.
      if (!rows.every(jsonValue)) {
        return { mode: 'sql', checks, verdict: 'unverified', reason: 'Query returned values that cannot be represented safely as JSON' };
      }
      const pass = isDeepStrictEqual(rows, expected);
      checks.push({ name: 'rows', actual: rows, expected, pass });
      return { mode: 'sql', checks, verdict: pass ? 'pass' : 'fail' };
    } catch {
      // SQLite error messages can contain database paths or SQL supplied by the caller.
      return { mode: 'sql', checks, verdict: 'unverified', reason: 'Could not open the database or execute the query read-only' };
    } finally {
      if (db) db.close();
    }
  });
}
