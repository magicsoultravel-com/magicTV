/** Unit tests for js/epg/xmltvParser.js */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    parseXmltvDate,
    programmesForDay,
    pickNowNext,
    localDayBounds,
    formatProgrammeTime
} from '../js/epg/xmltvParser.js';

const at = (raw) => parseXmltvDate(raw);

/** Two consecutive CNN.us slots, in feed order. */
const PROGS = [
    { channelId: 'CNN.us', title: 'News Hour', start: at('20250822120000 +0000'), stop: at('20250822130000 +0000'), desc: 'Breaking news' },
    { channelId: 'CNN.us', title: 'Talk Show', start: at('20250822130000 +0000'), stop: at('20250822140000 +0000') }
];

test('parseXmltvDate parses XMLTV datetime with timezone', () => {
    const ms = parseXmltvDate('20250822120000 +0000');
    const d = new Date(ms);
    assert.equal(d.getUTCFullYear(), 2025);
    assert.equal(d.getUTCMonth(), 7);
    assert.equal(d.getUTCDate(), 22);
    assert.equal(d.getUTCHours(), 12);
});

test('parseXmltvDate applies the offset and rejects junk', () => {
    const withTz = parseXmltvDate('20250822120000 +0200');
    const withoutTz = parseXmltvDate('20250822120000');
    assert.equal(withoutTz - withTz, 2 * 60 * 60 * 1000, '+0200 is two hours ahead of UTC');
    assert.ok(Number.isNaN(parseXmltvDate('not a date')));
    assert.ok(Number.isNaN(parseXmltvDate('')));
    assert.ok(Number.isNaN(parseXmltvDate(null)));
});

test('programmesForDay filters by local day bounds', () => {
    const noon = at('20250822120000 +0000');
    const bounds = localDayBounds(noon, 0);
    const day = programmesForDay(PROGS, bounds.start, bounds.end);
    assert.equal(day.length, 2);
    // A window that ends before the first programme yields nothing.
    assert.deepEqual(programmesForDay(PROGS, bounds.start - 7200000, bounds.start - 3600000), []);
    // Non-array input is tolerated.
    assert.deepEqual(programmesForDay(null, bounds.start, bounds.end), []);
});

test('localDayBounds returns a 24h window from local midnight', () => {
    const ref = at('20250822120000 +0000');
    const today = localDayBounds(ref, 0);
    const tomorrow = localDayBounds(ref, 1);
    assert.equal(today.end - today.start, 24 * 60 * 60 * 1000);
    assert.equal(new Date(today.start).getHours(), 0);
    assert.equal(new Date(today.start).getMinutes(), 0);
    assert.equal(tomorrow.start, today.end);
});

test('pickNowNext finds current and next programme', () => {
    const duringFirst = at('20250822123000 +0000');
    const { current, next } = pickNowNext(PROGS, duringFirst);
    assert.equal(current?.title, 'News Hour');
    assert.equal(next?.title, 'Talk Show');
});

test('pickNowNext resolves the slot boundary and the empty ends', () => {
    const inSecond = pickNowNext(PROGS, at('20250822130000 +0000'));
    assert.equal(inSecond.current?.title, 'Talk Show');
    assert.equal(inSecond.next, null);

    const later = pickNowNext(PROGS, at('20250822150000 +0000'));
    assert.equal(later.current, null);
    assert.equal(later.next, null);

    const early = pickNowNext(PROGS, at('20250822100000 +0000'));
    assert.equal(early.current, null);
    assert.equal(early.next?.title, 'News Hour');
});

test('formatProgrammeTime returns localized time string', () => {
    const ms = parseXmltvDate('20250822120000 +0000');
    const s = formatProgrammeTime(ms, { hour: '2-digit', minute: '2-digit', hour12: false, timeZone: 'UTC' });
    assert.match(s, /12:00/);
    assert.equal(formatProgrammeTime(NaN), '—');
});
