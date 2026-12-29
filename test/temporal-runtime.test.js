import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { dateToZdt, toInstant, zdtToDate } from '../dist/time.mjs';
import { RuleSource } from '../dist/engine.mjs';
import { buildRuleSpec, normalizeOptions, parseRuleString } from '../dist/rule.mjs';

test('time helpers use native Temporal through the second passage of a local hour', () => {
  const instant = new Date('2026-10-25T01:30:00Z');
  const value = dateToZdt(instant, 'Europe/Paris');

  assert.ok(value instanceof globalThis.Temporal.ZonedDateTime);
  assert.ok(toInstant(instant) instanceof globalThis.Temporal.Instant);
  assert.equal(value.toString(), '2026-10-25T02:30:00+01:00[Europe/Paris]');
  assert.equal(zdtToDate(value).toISOString(), instant.toISOString());
});

test('native query bounds preserve nanosecond precision and return native calendar values', () => {
  const spec = buildRuleSpec(normalizeOptions(parseRuleString(
    'DTSTART:20261228T112328Z\nRRULE:FREQ=YEARLY;RSCALE=HEBREW;BYMONTH=1;BYMONTHDAY=1;BYHOUR=9;COUNT=2',
  )));
  const source = new RuleSource(spec);
  const bound = Temporal.Instant.from('2027-10-02T09:23:27.999999999Z');
  const next = source.after(bound, false);
  assert.ok(next instanceof Temporal.ZonedDateTime);
  assert.equal(next.calendarId, 'hebrew');
  assert.equal(toInstant(next).epochNanoseconds, bound.epochNanoseconds + 1n);
  assert.ok(source.occursAt(next.toInstant()));
  assert.equal(source.occursAt(bound), false);
});

test('the package and its emitted modules and declarations have no Temporal dependency', () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.ok(!manifest.dependencies?.['temporal-polyfill']);
  const dist = new URL('../dist/', import.meta.url);
  for (const file of readdirSync(dist).filter(name => /\.(mjs|d\.mts)$/.test(name))) {
    assert.doesNotMatch(readFileSync(new URL(file, dist), 'utf8'), /temporal-(polyfill|spec|utils)/, file);
  }
});

test('native Temporal can advance non-ISO calendars by months and years', () => {
  const start = Temporal.Instant.from('2026-12-28T11:23:28Z').toZonedDateTimeISO('UTC');
  for (const calendar of ['hebrew', 'chinese', 'indian']) {
    const date = start.withCalendar(calendar);
    assert.equal(date.add({ years: 1 }).year, date.year + 1);
    assert.notEqual(date.add({ months: 1 }).monthCode, date.monthCode);
  }
});

function checkRuntime(setup, shouldReject = false) {
  execFileSync(process.execPath, ['--input-type=module', '--eval', String.raw`
    import assert from 'node:assert/strict';
    ${setup}
    const temporal = globalThis.Temporal;
    await import('./options.mjs'); // This entry does not use Temporal.
    for (const name of ['index', 'engine', 'time', 'rule', 'text']) {
      const entry = import('./' + name + '.mjs');
      if (${shouldReject}) {
        await assert.rejects(entry, /@rrulenet\/core requires .*Temporal.*Node\.js 26\.5\.0 or later/);
      } else {
        await entry;
      }
    }
    assert.equal(globalThis.Temporal, temporal);
  `], { cwd: new URL('../dist/', import.meta.url), stdio: 'pipe' });
}

function nodeVersion(version) {
  return `Object.defineProperty(process.versions, 'node', { value: '${version}' });`;
}

test('engine entry points enforce the Node 26.5 minimum even when Temporal exists', () => {
  for (const minor of [0, 1, 2, 3, 4]) checkRuntime(nodeVersion(`26.${minor}.0`), true);
  for (const version of ['26.5.0', '26.13.0', '27.0.0']) checkRuntime(nodeVersion(version));
});

test('Workers with a Node-branded process still require Temporal', () => {
  for (const version of ['22.23.4', '24.22.2']) {
    const worker = `
      ${nodeVersion(version)}
      globalThis.Cloudflare = { compatibilityFlags: { nodejs_compat: true } };
    `;
    checkRuntime(worker);
    checkRuntime(worker + 'delete globalThis.Temporal;', true);
  }
});

test('unrelated Cloudflare globals do not bypass the Node minimum', () => {
  for (const flags of ['{}', '{ nodejs_compat: false }']) {
    checkRuntime(`
      ${nodeVersion('26.4.0')}
      globalThis.Cloudflare = { compatibilityFlags: ${flags} };
    `, true);
  }
});

test('engine entry points explain the runtime requirement when Temporal is missing', () => {
  checkRuntime('delete globalThis.Temporal;', true);
});

test('native Temporal works without Node and with compatibility versions', () => {
  checkRuntime('delete globalThis.process;');
  checkRuntime("globalThis.process = { versions: { node: '22.0.0' } };");
  for (const runtime of ['deno', 'bun']) {
    checkRuntime(`
      ${nodeVersion('22.0.0')}
      process.versions.${runtime} = '1.0.0';
    `);
  }
});
