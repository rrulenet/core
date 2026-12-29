import test from 'node:test';
import assert from 'node:assert/strict';
import { datetime, Frequency, RRule } from './support/compat.js';
import { listToTextLocales, registerToTextLocale, textMergeDescriptorForRuleBase } from '../dist/text.mjs';

const dtstart = datetime(2026, 4, 14, 0, 0, 0);

for (const freq of [Frequency.HOURLY, Frequency.MINUTELY, Frequency.SECONDLY]) {
  test('text: explicit minutes and seconds remain distinct in every locale for frequency ' + freq, () => {
    const rules = [10, 40].map(bysecond => new RRule({ freq, dtstart, byminute: 15, bysecond, count: 2 }));
    for (const locale of listToTextLocales()) {
      const [early, late] = rules.map(rule => rule.toText({ locale }));
      assert.match(early, /15.*10/, locale);
      assert.match(late, /15.*40/, locale);
      assert.notEqual(early, late, locale);
      for (const rule of rules) {
        assert.equal(rule.isFullyConvertibleToText({ locale }), true, locale);
        assert.equal(textMergeDescriptorForRuleBase(rule.options, { locale }), rule.toText({ locale }), locale);
      }
    }
  });
}

test('text: minute and second lists retain zero and describe independent selectors', () => {
  const rule = new RRule({ freq: Frequency.HOURLY, byminute: [0, 45], bysecond: [0, 20], dtstart });
  assert.equal(rule.toText(), 'every hour at minute 0 and 45 and at second 0 and 20');
  assert.equal(rule.toText({ locale: 'fr' }), 'chaque heure à la minute 0 et 45 et à la seconde 0 et 20');
  registerToTextLocale('en-fallback', { intl: 'invalid_locale', conjunction: '&' });
  assert.equal(rule.toText({ locale: 'en-fallback' }), 'every hour at minute 0 & 45 & at second 0 & 20');
  assert.equal(rule.toText(), 'every hour at minute 0 and 45 and at second 0 and 20');
  assert.equal(rule.isFullyConvertibleToText(), true);
});

test('text: custom selector phrases and conjunctions are respected', () => {
  const rule = new RRule({ freq: Frequency.MINUTELY, byminute: 5, bysecond: 0 });
  registerToTextLocale('en-clock', {
    minutesPhrase: value => 'm=' + value,
    secondsPhrase: value => 's=' + value,
    conjunction: '&',
  });
  assert.equal(rule.toText({ locale: 'en-clock' }), 'every minute m=5 & s=0');
  for (const [missing, expected] of [['minutesPhrase', 's=0'], ['secondsPhrase', 'm=5']]) {
    const locale = 'en-clock-' + missing;
    registerToTextLocale(locale, { [missing]: () => '' }, 'en-clock');
    assert.equal(rule.toText({ locale }), 'every minute ' + expected);
    assert.equal(rule.isFullyConvertibleToText({ locale }), false);
  }
});

test('text: explicit hours and daily defaults still render full wall times', () => {
  for (const freq of [Frequency.HOURLY, Frequency.DAILY, Frequency.WEEKLY, Frequency.MONTHLY, Frequency.YEARLY]) {
    const rule = new RRule({ freq, byhour: freq === Frequency.HOURLY ? 9 : null,
      dtstart: datetime(2026, 4, 14, 9, 0, 0), byminute: 15, bysecond: 10 });
    assert.match(rule.toText(), / at 9:15:10 AM UTC$/);
    assert.match(rule.toText({ locale: 'fr' }), / à 09:15:10 UTC$/);
  }
});
