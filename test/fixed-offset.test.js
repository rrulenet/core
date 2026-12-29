import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRRuleStringComponents } from '../dist/index.mjs';
import { optionsToString, parseRuleString } from '../dist/rule.mjs';

for (const [tzid, utc] of [
  ['+05:45', '2026-03-06T18:30:00.000Z'],
  ['-03:30', '2026-03-07T03:45:00.000Z'],
  ['+00:00', '2026-03-07T00:15:00.000Z'],
]) {
  test('DTSTART round trip preserves the local clock and fixed offset ' + tzid, () => {
    const header = 'DTSTART;TZID="' + tzid + '"';
    const rule = ':20260307T001500\nRRULE:FREQ=DAILY;COUNT=3';
    const parsed = parseRuleString(header + ';VALUE=DATE-TIME' + rule);
    const serialized = optionsToString(parsed);
    assert.equal(serialized, header + rule);
    const restored = parseRuleString(serialized);
    assert.equal(restored.dtstart.toISOString(), utc);
    assert.deepEqual(restored, parsed);
  });

  test('read previously emitted unquoted offsets on all date properties ' + tzid, () => {
    const data = parseRRuleStringComponents([
      'DTSTART;VALUE=DATE-TIME;TZID=' + tzid + ':20260307T001500',
      'RRULE:FREQ=DAILY;COUNT=2',
      'RDATE;TZID=' + tzid + ';VALUE=DATE-TIME:20260307T001500,20260308T001500',
      'EXDATE;tzid=' + tzid + ':20260307T001500',
    ].join('\r\n'));
    assert.equal(data.tzid, tzid);
    assert.equal(data.dtstart.toISOString(), utc);
    assert.deepEqual(data.rdateValues.map(Number), [Date.parse(utc), Date.parse(utc) + 86400000]);
    assert.deepEqual(data.exdateValues.map(Number), [Date.parse(utc)]);
  });
}

test('embedded DTSTART accepts quoted and legacy offset parameters', () => {
  for (const token of ['"+05:30":', '+05:30:', '"+05:30"=', '+05:30=']) {
    const rule = parseRuleString('RRULE:FREQ=DAILY;DTSTART;TZID=' + token + '20260307T090000;COUNT=2');
    assert.equal(rule.dtstart.toISOString(), '2026-03-07T03:30:00.000Z');
    assert.equal(rule.tzid, '+05:30');
    assert.equal(rule.count, 2);
  }
});

test('legacy offset parsing leaves named zones, UTC, hour-only offsets and DATE unchanged', () => {
  for (const header of ['DTSTART;TZID=Etc/GMT+5', 'DTSTART;TZID=Europe/Paris', 'DTSTART;TZID=+05']) {
    const text = header + ':20260307T091500';
    assert.equal(optionsToString(parseRuleString(text)), text);
  }
  for (const text of ['DTSTART:20260307T091500Z', 'DTSTART;VALUE=DATE:20260307']) {
    assert.equal(optionsToString(parseRuleString(text)), text);
  }
  for (const bad of ['+24:00', '-00:60', '+05:3', '+05:30:15', '"+05:30']) {
    assert.throws(() => parseRuleString('DTSTART;TZID=' + bad + ':20260307T091500'), bad);
  }
});
