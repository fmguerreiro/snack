import { readFile } from 'node:fs/promises';
import { parseDocument } from 'yaml';

const timeout = 2_000;
const maxSteps = 30;

function mapping(value, required, optional = []) {
  if (!(value instanceof Map) || [...value.keys()].some(key => typeof key !== 'string' || ![...required, ...optional].includes(key)) ||
      required.some(key => !value.has(key))) throw new Error('Invalid YAML proof schema');
  return value;
}

function string(value, label, nonempty = false) {
  if (typeof value !== 'string' || (nonempty && !value.trim())) throw new Error(`Invalid ${label} in YAML proof`);
  return value;
}

async function readSteps(path) {
  const document = parseDocument(await readFile(path, 'utf8'), { uniqueKeys: true });
  if (document.errors.length || document.warnings.length) {
    throw new Error(`Invalid YAML proof: ${[...document.errors, ...document.warnings].map(error => error.message).join('; ')}`);
  }
  const root = mapping(document.toJS({ maxAliasCount: 0, mapAsMap: true }), ['steps']);
  const steps = root.get('steps');
  if (!Array.isArray(steps) || !steps.length || steps.length > maxSteps) throw new Error(`YAML proof must have 1 to ${maxSteps} steps`);
  let assertions = 0;
  const parsed = steps.map(step => {
    if (!(step instanceof Map) || step.size !== 1) throw new Error('Each YAML proof step must have exactly one action');
    const [[action, value]] = step;
    if (action === 'click') return { action, selector: string(value, 'selector', true) };
    if (action === 'reload') {
      if (value !== true) throw new Error('YAML reload must be true');
      return { action };
    }
    if (!['fill', 'press', 'expectText', 'expectVisible'].includes(action)) throw new Error(`Unknown YAML proof action: ${String(action)}`);
    const required = action === 'fill' ? ['selector', 'value'] : action === 'press' ? ['selector', 'key'] :
      action === 'expectText' ? ['selector', 'equals'] : ['selector'];
    const optional = action === 'expectVisible' ? ['equals', 'name'] : action === 'expectText' ? ['name'] : [];
    mapping(value, required, optional);
    const selector = string(value.get('selector'), 'selector', true);
    if (action === 'fill') return { action, selector, value: string(value.get('value'), 'fill value') };
    if (action === 'press') return { action, selector, key: string(value.get('key'), 'key', true) };
    assertions++;
    const name = value.has('name') ? string(value.get('name'), 'name', true) : `${action}: ${selector}`;
    const expected = action === 'expectText' ? string(value.get('equals'), 'expected text') : value.has('equals') ? value.get('equals') : true;
    if (action === 'expectVisible' && typeof expected !== 'boolean') throw new Error('Expected visibility must be a boolean');
    return { action, selector, name, expected };
  });
  if (!assertions) throw new Error('YAML proof must contain at least one assertion');
  return parsed;
}

async function waitForText(page, locator, expected) {
  const deadline = performance.now() + timeout;
  let actual = null;
  do {
    try {
      actual = await locator.textContent({ timeout: Math.max(1, deadline - performance.now()) });
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
      break;
    }
    if (actual === expected) break;
    const remaining = deadline - performance.now();
    if (remaining > 0) await page.waitForTimeout(Math.min(50, remaining));
  } while (performance.now() < deadline);
  return actual;
}

export async function proveYaml({ page, check, path }) {
  const steps = await readSteps(path);
  for (const step of steps) {
    if (step.action === 'reload') {
      await page.reload({ waitUntil: 'domcontentloaded', timeout });
      continue;
    }
    const locator = page.locator(step.selector);
    if (step.action === 'click') await locator.click({ timeout });
    else if (step.action === 'fill') await locator.fill(step.value, { timeout });
    else if (step.action === 'press') await locator.press(step.key, { timeout });
    else if (step.action === 'expectText') {
      check(step.name, await waitForText(page, locator, step.expected), step.expected);
    } else {
      let actual = step.expected;
      try {
        await locator.waitFor({ state: step.expected ? 'visible' : 'hidden', timeout });
      } catch (error) {
        if (error.name !== 'TimeoutError') throw error;
        actual = !step.expected;
      }
      check(step.name, actual, step.expected);
    }
  }
}
