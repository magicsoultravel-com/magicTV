/**
 * Catalog refresh progress tests.
 *
 * The refresh pill needs real progress: bytes received while streaming the
 * catalog bodies, forced phase changes for processing/saving, a final 100%,
 * and never backwards. A broken listener must never abort the refresh.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import {
    IptvOrgTvProvider,
    setCatalogFetchTimeoutMs,
    setCatalogProgressListener
} from '../js/tvProviders/iptvOrgTv.js';

setCatalogFetchTimeoutMs(500);

before(() => {
    globalThis.localStorage = {
        _m: new Map(),
        getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
        setItem(k, v) { this._m.set(k, String(v)); },
        removeItem(k) { this._m.delete(k); }
    };
    globalThis.indexedDB = undefined;
});

const encoder = new TextEncoder();

/** Response stub whose body is a readable stream of fixed-size chunks. */
function streamedResponse(text, chunkSize = 64 * 1024) {
    const bytes = encoder.encode(text);
    let offset = 0;
    return {
        ok: true,
        body: {
            getReader() {
                return {
                    async read() {
                        if (offset >= bytes.length) return { done: true, value: undefined };
                        const value = bytes.slice(offset, offset + chunkSize);
                        offset += chunkSize;
                        return { done: false, value };
                    },
                    async cancel() { offset = bytes.length; }
                };
            }
        },
        json: async () => JSON.parse(text)
    };
}

/** ~1.2 MB channels.json so the download crosses several progress percents. */
function bigChannelsJson() {
    const rows = [
        { id: 'BBC:us', name: 'BBC', country: 'us', categories: [], logo: '', is_nsfw: false }
    ];
    const padding = 'x'.repeat(4000);
    for (let i = 0; i < 300; i += 1) {
        rows.push({ id: `PAD${i}:us`, name: padding, country: 'us', categories: [], logo: '', is_nsfw: false });
    }
    return JSON.stringify(rows);
}

function installNetwork() {
    const channelsText = bigChannelsJson();
    const streamsText = JSON.stringify([
        { channel: 'BBC:us', url: 'https://example.com/bbc.m3u8' }
    ]);
    const countriesText = JSON.stringify([{ code: 'us', name: 'United States' }]);
    globalThis.fetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/channels.json')) return streamedResponse(channelsText);
        if (u.endsWith('/streams.json')) return streamedResponse(streamsText);
        if (u.endsWith('/countries.json')) return streamedResponse(countriesText);
        if (u.endsWith('/categories.json')) return streamedResponse('[]');
        if (u.endsWith('/blocklist.json')) return streamedResponse('[]');
        throw new Error(`unexpected fetch url: ${u}`);
    };
}

test('catalog refresh emits monotonic progress from 0 to 1 with download + phase labels', async () => {
    installNetwork();
    const events = [];
    setCatalogProgressListener((progress) => events.push(progress));
    try {
        const countries = await IptvOrgTvProvider.getCountries({ refresh: true });
        assert.equal(countries.length, 1);
    } finally {
        setCatalogProgressListener(null);
    }

    assert.ok(events.length >= 4, `expected several progress events, got ${events.length}`);
    assert.deepEqual(events[0], { fraction: 0, label: 'Starting refresh' });
    assert.deepEqual(events[events.length - 1], { fraction: 1, label: 'Refresh complete' });

    for (const event of events) {
        assert.ok(Number.isFinite(event.fraction), 'fraction is numeric');
        assert.ok(event.fraction >= 0 && event.fraction <= 1, `fraction in range, got ${event.fraction}`);
        assert.equal(typeof event.label, 'string');
        assert.ok(event.label.length > 0);
    }
    for (let i = 1; i < events.length; i += 1) {
        assert.ok(
            events[i].fraction >= events[i - 1].fraction,
            `progress must never move backwards (${events[i - 1].fraction} → ${events[i].fraction})`
        );
    }

    const download = events.filter((e) => e.label === 'Downloading catalog');
    assert.ok(download.length >= 1, 'byte progress events are emitted while streaming the bodies');
    assert.ok(
        download.some((e) => e.fraction > 0 && e.fraction < 0.85),
        'download progress lands inside the download share of the bar'
    );
    assert.ok(events.some((e) => e.label === 'Updating countries & counts'));
    assert.ok(events.some((e) => e.label === 'Saving offline copy'));
});

test('a throwing progress listener never aborts the catalog refresh', async () => {
    installNetwork();
    setCatalogProgressListener(() => {
        throw new Error('listener exploded');
    });
    try {
        const countries = await IptvOrgTvProvider.getCountries({ refresh: true });
        assert.equal(countries.length, 1, 'refresh completes even when the listener throws');
    } finally {
        setCatalogProgressListener(null);
    }
});
