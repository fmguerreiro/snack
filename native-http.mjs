import { isDeepStrictEqual, parseArgs } from 'node:util';
import { parseAssertionJson, runOptions, runSettings, saveRun } from './verification-run.mjs';

export const httpUsage = 'Usage: snack http <method> <url> --check <requirement> --revision <build> [--out <dir>] --expect-status <status> [--expect-json <json>] [--body-json <json>] [--header <name: value>]... [--timeout-ms <ms>]';

function jsonOption(value, name, parse = JSON.parse) {
  try {
    return parse(value);
  } catch (error) {
    throw new Error(`--${name}: ${error instanceof SyntaxError ? 'must be valid JSON' : error.message}`);
  }
}

function parseHttp(args) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      ...runOptions,
      'expect-status': { type: 'string' },
      'expect-json': { type: 'string' },
      'body-json': { type: 'string' },
      header: { type: 'string', multiple: true },
      'timeout-ms': { type: 'string', default: '5000' },
    },
  });
  if (positionals.length !== 2) throw new Error(httpUsage);
  const settings = runSettings(values);
  const method = positionals[0].toUpperCase();
  if (!/^[!#$%&'*+.^_`|~0-9A-Z-]+$/.test(method) || ['CONNECT', 'TRACE', 'TRACK'].includes(method)) {
    throw new Error('Invalid HTTP method');
  }
  let url;
  try {
    url = new URL(positionals[1]);
  } catch {
    throw new Error('URL must be a valid HTTP(S) URL without credentials');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('URL must be a valid HTTP(S) URL without credentials');
  }
  if (!/^[0-9]{3}$/.test(values['expect-status'] ?? '') || Number(values['expect-status']) < 100 || Number(values['expect-status']) > 599) {
    throw new Error('--expect-status must be an HTTP status from 100 to 599');
  }
  if (!/^[0-9]+$/.test(values['timeout-ms']) || Number(values['timeout-ms']) < 1 || Number(values['timeout-ms']) > 2147483647) {
    throw new Error('--timeout-ms must be an integer from 1 to 2147483647');
  }
  const hasExpectedJson = values['expect-json'] !== undefined;
  const expectedJson = hasExpectedJson ? jsonOption(values['expect-json'], 'expect-json', parseAssertionJson) : undefined;
  const hasBody = values['body-json'] !== undefined;
  const body = hasBody ? values['body-json'] : undefined;
  if (hasBody) jsonOption(body, 'body-json');
  if (hasBody && (method === 'GET' || method === 'HEAD')) throw new Error(`${method} cannot have a request body`);
  const headers = new Headers();
  for (const header of values.header ?? []) {
    const separator = header.indexOf(':');
    if (separator < 1) throw new Error('--header must have the form Name: value');
    try {
      headers.append(header.slice(0, separator), header.slice(separator + 1).trim());
    } catch {
      throw new Error('--header must have a valid name and value');
    }
  }
  if (hasBody && !headers.has('content-type')) headers.set('content-type', 'application/json');
  return { settings, method, url, headers, body, hasExpectedJson, expectedJson,
    expectedStatus: Number(values['expect-status']), timeout: Number(values['timeout-ms']) };
}

export async function httpCommand(args) {
  const request = parseHttp(args);
  return saveRun(request.settings, async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), request.timeout);
    const checks = [];
    try {
      const response = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        redirect: 'manual',
        signal: controller.signal,
      });
      checks.push({ name: 'status', actual: response.status, expected: request.expectedStatus,
        pass: response.status === request.expectedStatus });
      if (request.hasExpectedJson) {
        const text = await response.text();
        let actual;
        try {
          actual = parseAssertionJson(text);
        } catch (error) {
          if (!(error instanceof SyntaxError)) {
            return { mode: 'http', checks, verdict: 'unverified', reason: `Response: ${error.message}` };
          }
          checks.push({ name: 'json', actual: 'Response is not valid JSON', expected: request.expectedJson, pass: false });
          return { mode: 'http', checks, verdict: 'fail' };
        }
        checks.push({ name: 'json', actual, expected: request.expectedJson, pass: isDeepStrictEqual(actual, request.expectedJson) });
      } else if (response.body) {
        await response.body.cancel();
      }
      return { mode: 'http', checks, verdict: checks.every((check) => check.pass) ? 'pass' : 'fail' };
    } catch {
      return { mode: 'http', checks, verdict: 'unverified', reason: controller.signal.aborted ? 'HTTP request timed out' : 'HTTP request or response body could not be read' };
    } finally {
      clearTimeout(timer);
    }
  });
}
