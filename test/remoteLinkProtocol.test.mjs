/** Phone-remote ↔ TV link protocol (pure helpers, no DOM). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    REMOTE_LINK_VERSION, isAllowedRemoteAction, isDigitAction, isRemoteSlotId,
    parseAppRole, parseLinkEndpoint, createActionMessage,
    parseRemoteMessage, normalizeSlotSnapshot, parseStateSnapshot
} from '../js/remoteLinkProtocol.js';

test('parseAppRole accepts display/remote, rejects everything else', () => {
    assert.equal(parseAppRole('?role=display'), 'display');
    assert.equal(parseAppRole('?role=remote'), 'remote');
    assert.equal(parseAppRole('?role=DISPLAY'), null);
    assert.equal(parseAppRole(''), null);
    assert.equal(parseAppRole(null), null);
    assert.equal(parseAppRole('?ch=iptv-org%3ACNN.us&role=remote'), 'remote');
});

test('parseLinkEndpoint needs host + valid port', () => {
    assert.deepEqual(parseLinkEndpoint('?linkHost=192.168.1.50&linkPort=8765'), { host: '192.168.1.50', port: 8765 });
    assert.equal(parseLinkEndpoint('?linkHost=192.168.1.50'), null);
    assert.equal(parseLinkEndpoint('?linkPort=8765'), null);
    assert.equal(parseLinkEndpoint('?linkHost=x&linkPort=0'), null);
    assert.equal(parseLinkEndpoint('?linkHost=x&linkPort=70000'), null);
    assert.equal(parseLinkEndpoint(''), null);
});

test('allowlist mirrors remote actions plus digit keys', () => {
    for (const action of ['chan-up', 'chan-down', 'vol-up', 'play', 'stop', 'mute', 'play-all', 'stop-all', 'mute-all', 'fav', 'rotate', 'power-off', 'tv-travel-quick']) {
        assert.equal(isAllowedRemoteAction(action), true, action);
    }
    for (let d = 0; d <= 9; d++) assert.equal(isAllowedRemoteAction(`digit-${d}`), true);
    assert.equal(isAllowedRemoteAction('share-copy-stream'), false);
    assert.equal(isAllowedRemoteAction('chan-bind-toggle'), false);
    assert.equal(isAllowedRemoteAction(''), false);
    assert.equal(isAllowedRemoteAction(null), false);
    assert.equal(isDigitAction('digit-12'), false);
});

test('parseRemoteMessage normalizes actions and rejects junk', () => {
    assert.deepEqual(
        parseRemoteMessage({ v: 1, type: 'action', action: 'chan-up', slotId: 'topLeft' }),
        { v: 1, type: 'action', action: 'chan-up', slotId: 'topLeft' }
    );
    assert.deepEqual(
        parseRemoteMessage(JSON.stringify({ type: 'action', action: 'mute' })),
        { v: 1, type: 'action', action: 'mute' }
    );
    assert.equal(parseRemoteMessage({ v: 2, type: 'action', action: 'mute' }), null);
    assert.equal(parseRemoteMessage({ type: 'action', action: 'nope' }), null);
    assert.equal(parseRemoteMessage({ type: 'action', action: 'mute', slotId: 'bogus' }), null);
    assert.equal(parseRemoteMessage('not json'), null);
    assert.equal(parseRemoteMessage(null), null);
});

test('parseRemoteMessage validates focus/screen/layout/volume', () => {
    assert.deepEqual(parseRemoteMessage({ type: 'focus', slotId: 'center' }),
        { v: 1, type: 'focus', slotId: 'center' });
    assert.equal(parseRemoteMessage({ type: 'focus', slotId: 'nope' }), null);
    assert.deepEqual(parseRemoteMessage({ type: 'screen', slotId: 'topLeft', enabled: true }),
        { v: 1, type: 'screen', slotId: 'topLeft', enabled: true });
    assert.deepEqual(parseRemoteMessage({ type: 'screen-add' }),
        { v: 1, type: 'screen-add' });
    assert.deepEqual(parseRemoteMessage({ type: 'layout', mode: 'theatre-wide' }),
        { v: 1, type: 'layout', mode: 'theatre-wide' });
    assert.equal(parseRemoteMessage({ type: 'layout', mode: 'spinny' }), null);
    assert.deepEqual(parseRemoteMessage({ type: 'volume', value: 1.7, master: true }),
        { v: 1, type: 'volume', value: 1, master: true });
    assert.equal(parseRemoteMessage({ type: 'volume', value: 'loud' }), null);
});

test('parseRemoteMessage validates play/favorite/settings/radio (v2)', () => {
    assert.deepEqual(
        parseRemoteMessage({ type: 'play', channelKey: 'iptv-org:CNN.us', slotId: 'center' }),
        { v: 1, type: 'play', channelKey: 'iptv-org:CNN.us', slotId: 'center' }
    );
    assert.equal(parseRemoteMessage({ type: 'play', channelKey: 'no-colon' }), null);
    assert.equal(parseRemoteMessage({ type: 'play', channelKey: 'iptv-org:CNN.us', slotId: 'bogus' }), null);
    assert.equal(parseRemoteMessage({ type: 'play', channelKey: 'http://evil/x' }), null);

    assert.deepEqual(
        parseRemoteMessage({ type: 'favorite', channelKey: 'iptv-org:BBC.uk' }),
        { v: 1, type: 'favorite', channelKey: 'iptv-org:BBC.uk' }
    );

    // Settings: allowlist only, scalars only, empty-after-clean = reject.
    assert.deepEqual(
        parseRemoteMessage({ type: 'settings', patch: { maxScreens: 4, themeId: 'x', bufferSize: 60 } }),
        { v: 1, type: 'settings', patch: { maxScreens: 4, bufferSize: 60 } }
    );
    assert.equal(parseRemoteMessage({ type: 'settings', patch: { themeId: 'x' } }), null);
    assert.equal(parseRemoteMessage({ type: 'settings', patch: { maxScreens: { nested: 1 } } }), null);
    assert.equal(parseRemoteMessage({ type: 'settings' }), null);

    assert.deepEqual(
        parseRemoteMessage({ type: 'radio', action: 'toggle' }),
        { v: 1, type: 'radio', action: 'toggle' }
    );
    assert.deepEqual(
        parseRemoteMessage({ type: 'radio', action: 'volume', value: 2 }),
        { v: 1, type: 'radio', action: 'volume', value: 1 }
    );
    assert.equal(parseRemoteMessage({ type: 'radio', action: 'volume' }), null);
    assert.equal(parseRemoteMessage({ type: 'radio', action: 'explode' }), null);
    assert.deepEqual(
        parseRemoteMessage({ type: 'radio', action: 'play', stationKey: 'radio-browser:abc-123' }),
        { v: 1, type: 'radio', action: 'play', stationKey: 'radio-browser:abc-123' }
    );
});

test('snapshot v2 carries library/settings/radio defensively', () => {
    const snap = parseStateSnapshot({
        slots: {},
        favorites: [{ key: 'iptv-org:A.us', name: 'A', countrycode: 'US' }, { bad: true }],
        recents: [{ key: 'iptv-org:B.us', logo: 'l.png' }],
        settings: { maxScreens: 4, themeId: 'evil', bufferSize: 45 },
        radio: { playing: true, volume: 0.5, station: { key: 'radio-browser:x', name: 'Jazz' } }
    });
    assert.equal(snap.favorites.length, 1);
    assert.equal(snap.favorites[0].country, 'US');
    assert.equal(snap.recents.length, 1);
    assert.equal(snap.settings.maxScreens, 4);
    assert.equal(snap.settings.bufferSize, 45);
    assert.equal(snap.settings.themeId, undefined);
    assert.equal(snap.radio.playing, true);
    assert.equal(snap.radio.station.name, 'Jazz');
    assert.equal(snap.radio.volume, 0.5);

    const bare = parseStateSnapshot({ slots: {} });
    assert.deepEqual(bare.favorites, []);
    assert.deepEqual(bare.recents, []);
    assert.equal(bare.radio.station, null);
    assert.equal(bare.radio.enabled, true);
});

test('parseRemoteMessage validates swap/mosaic-play/import-data', () => {
    assert.deepEqual(
        parseRemoteMessage({ type: 'swap', fromSlotId: 'center', toSlotId: 'topLeft' }),
        { v: 1, type: 'swap', fromSlotId: 'center', toSlotId: 'topLeft' }
    );
    assert.equal(parseRemoteMessage({ type: 'swap', fromSlotId: 'center', toSlotId: 'center' }), null);
    assert.equal(parseRemoteMessage({ type: 'swap', fromSlotId: 'nope', toSlotId: 'center' }), null);

    assert.deepEqual(
        parseRemoteMessage({ type: 'mosaic-play', channelKeys: ['iptv-org:A.us', 'iptv-org:B.us'] }),
        { v: 1, type: 'mosaic-play', channelKeys: ['iptv-org:A.us', 'iptv-org:B.us'] }
    );
    assert.equal(parseRemoteMessage({ type: 'mosaic-play', channelKeys: [] }), null);
    assert.equal(parseRemoteMessage({ type: 'mosaic-play', channelKeys: ['bad'] }), null);
    assert.equal(
        parseRemoteMessage({ type: 'mosaic-play', channelKeys: Array.from({ length: 10 }, () => 'iptv-org:A.us') }),
        null
    );

    const payload = { format: 'magictv-user-data', version: 1, state: { favorites: [] } };
    assert.deepEqual(
        parseRemoteMessage({ type: 'import-data', payload }),
        { v: 1, type: 'import-data', mode: 'merge', payload }
    );
    assert.equal(parseRemoteMessage({ type: 'import-data', payload: { format: 'other' } }), null);
    assert.equal(parseRemoteMessage({ type: 'import-data' }), null);

    // Cast/guide snapshot coercion (unified cast core shape).
    const snap = parseStateSnapshot({
        slots: {},
        guideOpen: true,
        cast: { isCasting: true, castActiveSlotId: 'topLeft', playing: true, volume: 0.4, deviceName: 'Living Room' }
    });
    assert.equal(snap.guideOpen, true);
    assert.equal(snap.cast.active, true);
    assert.equal(snap.cast.slotId, 'topLeft');
    assert.equal(snap.cast.deviceName, 'Living Room');
});

test('createActionMessage stamps version and optional slot', () => {
    assert.deepEqual(createActionMessage('play'), { v: REMOTE_LINK_VERSION, type: 'action', action: 'play' });
    assert.deepEqual(createActionMessage('play', { slotId: 'center' }),
        { v: REMOTE_LINK_VERSION, type: 'action', action: 'play', slotId: 'center' });
});

test('slot ids match the mosaic set', () => {
    assert.equal(isRemoteSlotId('center'), true);
    assert.equal(isRemoteSlotId('midRight'), true);
    assert.equal(isRemoteSlotId('CENTER'), false);
});

test('normalizeSlotSnapshot coerces defensively', () => {
    assert.deepEqual(normalizeSlotSnapshot(null), {
        enabled: false, key: '', name: '', country: '', label: '',
        playing: false, wantPlaying: false, muted: false, volume: 1,
        preparing: false, favorite: false
    });
    const snap = normalizeSlotSnapshot({ enabled: 1, name: 'CNN', volume: 2, playing: 'yes' });
    assert.equal(snap.enabled, false);
    assert.equal(snap.volume, 1);
    assert.equal(snap.playing, false);
});

test('parseStateSnapshot keeps known slots and defaults safely', () => {
    const snap = parseStateSnapshot({
        v: 1, seq: 7, appVersion: '1.2.0', statusSlotId: 'topLeft', masterVolume: 0.5, maxScreens: 3,
        slots: {
            center: { enabled: true, name: 'BBC', volume: 0.8 },
            bogus: { name: 'Should be dropped' }
        }
    });
    assert.equal(snap.seq, 7);
    assert.equal(snap.maxScreens, 3);
    assert.equal(snap.statusSlotId, 'topLeft');
    assert.equal(snap.slots.center.name, 'BBC');
    assert.equal(snap.slots.bogus, undefined);
    assert.equal(parseStateSnapshot({}), null);
    assert.equal(parseStateSnapshot(null), null);
    assert.equal(parseStateSnapshot({ slots: {} }).statusSlotId, 'center');
    assert.equal(parseStateSnapshot({ slots: {} }).maxScreens, 6);
    assert.equal(parseStateSnapshot({ slots: {}, maxScreens: 99 }).maxScreens, 9);
    assert.equal(parseStateSnapshot({ slots: {}, maxScreens: 0 }).maxScreens, 1);
});
