/**
 * Countries-level refresh tests (global refresh from the browser header).
 *
 * BrowseView.refreshCountries({ refresh: true }) must reload the catalog,
 * repaint the country tiles + channel counts, dim the grid while it runs, and —
 * when the network fails — keep the previous tiles untouched and return false
 * so the header handler can show a failure toast instead of "Refreshed".
 */
import { test, before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

function makeElement(tag = 'div') {
    const children = [];
    const classes = new Set();
    const element = {
        tagName: String(tag).toUpperCase(),
        id: '',
        className: '',
        innerHTML: '',
        textContent: '',
        style: {},
        dataset: {},
        children,
        childElementCount: 0,
        classList: {
            add(...names) { names.forEach((n) => classes.add(n)); },
            remove(...names) { names.forEach((n) => classes.delete(n)); },
            toggle(name, force) {
                const on = force === undefined ? !classes.has(name) : !!force;
                if (on) classes.add(name); else classes.delete(name);
                return on;
            },
            contains(name) { return classes.has(name); }
        },
        setAttribute() {},
        getAttribute() { return null; },
        appendChild(child) {
            children.push(child);
            element.childElementCount = children.length;
            return child;
        },
        remove() {},
        addEventListener() {},
        dispatchEvent() { return true; },
        querySelector() { return null; },
        querySelectorAll() { return []; }
    };
    return element;
}

let container;
let BrowseView;
let setCatalogFetchTimeoutMs;
let setCatalogProgressListener;

before(async () => {
    globalThis.localStorage = {
        _m: new Map(),
        getItem(k) { return this._m.has(k) ? this._m.get(k) : null; },
        setItem(k, v) { this._m.set(k, String(v)); },
        removeItem(k) { this._m.delete(k); }
    };
    globalThis.indexedDB = undefined;
    globalThis.requestAnimationFrame = (cb) => { cb(0); return 0; };
    globalThis.window = {
        matchMedia: () => ({ matches: true, addEventListener() {}, removeEventListener() {} }),
        setTimeout: () => 0,
        clearTimeout: () => {},
        addEventListener() {},
        dispatchEvent: () => true
    };
    globalThis.CustomEvent = class CustomEvent {
        constructor(type, options = {}) {
            this.type = type;
            this.detail = options.detail;
        }
    };
    const body = makeElement('body');
    globalThis.document = {
        documentElement: makeElement('html'),
        body,
        getElementById: (id) => (id === 'countries-container' ? container : null),
        createElement: (tag) => makeElement(tag),
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener() {},
        removeEventListener() {}
    };

    ({ BrowseView } = await import('../js/browse/browseView.js'));
    ({ setCatalogFetchTimeoutMs, setCatalogProgressListener } = await import('../js/tvProviders/iptvOrgTv.js'));
    setCatalogFetchTimeoutMs(150);
    setCatalogProgressListener(null);
});

beforeEach(() => {
    container = makeElement('section');
    container.innerHTML = 'previous tiles';
});

function okResponse(body) {
    return { ok: true, json: async () => JSON.parse(body) };
}

function installNetwork({ fail = false } = {}) {
    globalThis.fetch = async (url) => {
        if (fail) throw new Error('offline');
        const u = String(url);
        if (u.endsWith('/channels.json')) {
            return okResponse(JSON.stringify([
                { id: 'BBC:us', name: 'BBC', country: 'us', categories: [], logo: '', is_nsfw: false },
                { id: 'CNN:us', name: 'CNN', country: 'us', categories: [], logo: '', is_nsfw: false }
            ]));
        }
        if (u.endsWith('/streams.json')) {
            return okResponse(JSON.stringify([
                { channel: 'BBC:us', url: 'https://example.com/bbc.m3u8' },
                { channel: 'CNN:us', url: 'https://example.com/cnn.m3u8' }
            ]));
        }
        if (u.endsWith('/countries.json')) {
            return okResponse(JSON.stringify([{ code: 'us', name: 'United States' }]));
        }
        if (u.endsWith('/categories.json')) return okResponse('[]');
        if (u.endsWith('/blocklist.json')) return okResponse('[]');
        throw new Error(`unexpected fetch url: ${u}`);
    };
}

function initBrowseView(overrides = {}) {
    const stamps = [];
    const appState = {
        activeTab: 'browse',
        catalogMode: 'tv',
        browseCountry: null,
        browseChannels: [],
        browseGeneration: 0,
        browseLoading: false,
        browseHasMore: false,
        countryFilter: '',
        browseQuery: '',
        countries: [],
        sortBy: {},
        sortDir: {},
        ...overrides.appState
    };
    BrowseView.init({
        appState,
        stampRefreshView: (key, ts) => stamps.push({ key, ts }),
        currentFilter: () => '',
        runBrowseTransition: (mutate) => {
            mutate?.();
            return Promise.resolve();
        },
        syncChrome: overrides.syncChrome
    });
    return { appState, stamps };
}

test('refreshCountries({ refresh: true }) reloads the catalog, dims the grid, and repaints counts', async () => {
    installNetwork();
    const { appState, stamps } = initBrowseView();

    let dimmedDuringRequest = null;
    const realFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
        if (dimmedDuringRequest === null) dimmedDuringRequest = container.classList.contains('is-refreshing');
        return realFetch(url);
    };

    const ok = await BrowseView.refreshCountries({ refresh: true });

    assert.equal(ok, true, 'successful refresh reports ok');
    assert.equal(dimmedDuringRequest, true, 'grid is dimmed while the catalog downloads');
    assert.equal(container.classList.contains('is-refreshing'), false, 'dim cleared after refresh');
    assert.equal(appState.countries.length, 1);
    assert.equal(appState.countries[0].name, 'United States');
    assert.equal(appState.countries[0].stationcount, 2);
    assert.match(container.innerHTML, /United States/, 'country tile repainted');
    assert.match(container.innerHTML, /2 channels/, 'channel count updated');
    const stamp = stamps.find((s) => s.key === 'browseCountries');
    assert.ok(stamp, 'browseCountries refresh stamped');
    assert.ok(stamp.ts > 0, 'stamp uses the provider refresh time');
});

test('a failed global refresh keeps the old tiles and reports failure', async () => {
    installNetwork();
    const { appState, stamps } = initBrowseView();
    assert.equal(await BrowseView.refreshCountries({ refresh: true }), true, 'precondition: catalog loaded');
    const countriesBefore = appState.countries;
    const tilesBefore = container.innerHTML;
    const stampsBefore = stamps.length;

    installNetwork({ fail: true });
    const ok = await BrowseView.refreshCountries({ refresh: true });

    assert.equal(ok, false, 'failed refresh reports not ok');
    assert.equal(container.classList.contains('is-refreshing'), false, 'dim cleared after failure');
    assert.equal(appState.countries, countriesBefore, 'country list untouched');
    assert.equal(container.innerHTML, tilesBefore, 'rendered tiles untouched');
    assert.equal(stamps.length, stampsBefore, 'no refresh stamp on failure');
});

test('browseCountry / showCountriesView / restoreView sync the header chrome', async () => {
    installNetwork();
    let syncCalls = 0;
    const { appState } = initBrowseView({ syncChrome: () => { syncCalls += 1; } });

    const loadMore = BrowseView.loadMoreChannels;
    BrowseView.loadMoreChannels = async () => {};
    try {
        await BrowseView.browseCountry('us');
    } finally {
        BrowseView.loadMoreChannels = loadMore;
    }
    assert.equal(appState.browseCountry, 'us');
    assert.ok(syncCalls >= 1, 'drilling into a country syncs chrome (refresh label)');

    const beforeShow = syncCalls;
    BrowseView.showCountriesView();
    await Promise.resolve();
    assert.equal(appState.browseCountry, null);
    assert.ok(syncCalls > beforeShow, 'returning to the countries level syncs chrome');

    const beforeRestore = syncCalls;
    BrowseView.restoreView();
    assert.ok(syncCalls > beforeRestore, 'restoreView syncs chrome (refresh visibility/label)');
});
