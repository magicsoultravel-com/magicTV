/**
 * Catalog refresh fallback tests.
 *
 * A failed manual refresh must keep the last good catalog so the country list,
 * channel counts and playback stay usable (only a first-ever offline boot
 * degrades to an empty catalog), getLastRefreshed() must not move on failure
 * (callers infer failure from an unchanged stamp), and a connection that dies
 * mid-body must time out instead of hanging.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import {
    IptvOrgTvProvider,
    setCatalogFetchTimeoutMs
} from '../js/tvProviders/iptvOrgTv.js';

setCatalogFetchTimeoutMs(120);

before(() => {
    globalThis.localStorage = {
        _m: new Map(),
        getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
        setItem(k, v) { this._m.set(k, String(v)); },
        removeItem(k) { this._m.delete(k); }
    };
    // Force IndexedDBStore into its in-memory fallback (no DB in Node).
    globalThis.indexedDB = undefined;
});

const encoder = new TextEncoder();

function okResponse(body) {
    return {
        ok: true,
        json: async () => JSON.parse(body)
    };
}

function catalogFetch({ channels, streams, countries }) {
    return async (url) => {
        const u = String(url);
        if (u.endsWith('/channels.json')) return okResponse(JSON.stringify(channels));
        if (u.endsWith('/streams.json')) return okResponse(JSON.stringify(streams));
        if (u.endsWith('/countries.json')) return okResponse(JSON.stringify(countries));
        if (u.endsWith('/categories.json')) return okResponse('[]');
        if (u.endsWith('/blocklist.json')) return okResponse('[]');
        throw new Error(`unexpected fetch url: ${u}`);
    };
}

test('first boot with no network degrades to an empty catalog and no refresh stamp', async () => {
    globalThis.fetch = async () => {
        throw new Error('offline');
    };

    const countries = await IptvOrgTvProvider.getCountries();
    assert.deepEqual(countries, [], 'no cached or downloaded catalog → empty list');
    assert.equal(IptvOrgTvProvider.getLastRefreshed(), 0, 'failed boot must not stamp a refresh');
});

test('a successful refresh downloads the catalog and stamps the refresh time', async () => {
    globalThis.fetch = catalogFetch({
        channels: [
            { id: 'BBC:us', name: 'BBC', country: 'us', categories: [], logo: '', is_nsfw: false },
            { id: 'CNN:us', name: 'CNN', country: 'us', categories: [], logo: '', is_nsfw: false }
        ],
        streams: [
            { channel: 'BBC:us', url: 'https://example.com/bbc.m3u8' },
            { channel: 'CNN:us', url: 'https://example.com/cnn.m3u8' }
        ],
        countries: [{ code: 'us', name: 'United States' }]
    });

    const countries = await IptvOrgTvProvider.getCountries({ refresh: true });
    assert.equal(countries.length, 1);
    assert.equal(countries[0].iso_3166_1, 'us');
    assert.equal(countries[0].name, 'United States');
    assert.equal(countries[0].stationcount, 2);
    assert.ok(IptvOrgTvProvider.getLastRefreshed() > 0, 'successful refresh stamps a time');
});

test('a failed manual refresh keeps the last good catalog and leaves the stamp untouched', async () => {
    const stampBefore = IptvOrgTvProvider.getLastRefreshed();
    assert.ok(stampBefore > 0, 'precondition: previous test loaded a catalog');

    globalThis.fetch = async () => {
        throw new Error('offline');
    };

    const countries = await IptvOrgTvProvider.getCountries({ refresh: true });
    assert.equal(countries.length, 1, 'previous country list survives the failed refresh');
    assert.equal(countries[0].stationcount, 2, 'channel counts stay intact');
    assert.equal(
        IptvOrgTvProvider.getLastRefreshed(),
        stampBefore,
        'failed refresh must not bump the stamp — callers detect failure from it'
    );

    const channel = await IptvOrgTvProvider.getChannelById('BBC:us');
    assert.equal(channel?.channelId, 'BBC:us', 'channels still resolve after a failed refresh');
});

test('a body that stalls mid-download times out, keeps the catalog, and does not hang', async () => {
    const stampBefore = IptvOrgTvProvider.getLastRefreshed();
    globalThis.fetch = async () => {
        let reads = 0;
        return {
            ok: true,
            body: {
                getReader() {
                    return {
                        read() {
                            reads += 1;
                            if (reads === 1) {
                                return Promise.resolve({ done: false, value: encoder.encode('[') });
                            }
                            return new Promise(() => {}); // connection died mid-body
                        },
                        cancel() { return Promise.resolve(); }
                    };
                }
            },
            json: async () => []
        };
    };

    const t0 = Date.now();
    const countries = await IptvOrgTvProvider.getCountries({ refresh: true });
    const elapsed = Date.now() - t0;

    assert.ok(elapsed < 5000, `stalled body must be bounded by the timeout, took ${elapsed}ms`);
    assert.equal(countries.length, 1, 'previous catalog kept when the body download stalls');
    assert.equal(IptvOrgTvProvider.getLastRefreshed(), stampBefore, 'stalled refresh adds no stamp');
});
