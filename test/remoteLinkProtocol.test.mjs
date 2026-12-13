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
