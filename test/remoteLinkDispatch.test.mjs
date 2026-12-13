/** Display-side dispatch: phone messages -> existing handlers -> snapshot. */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
const calls = { remote: [], tile: [], status: [], side: [], layout: [], volume: [], sharedVolume: [] };

function resetCalls() {
    for (const key of Object.keys(calls)) calls[key].length = 0;
}

before(async () => {
    globalThis.localStorage = {
        getItem: (k) => (store.has(k) ? store.get(k) : null),
        setItem: (k, v) => store.set(k, String(v)),
        removeItem: (k) => store.delete(k)
    };
    globalThis.window = {
        innerWidth: 1280,
        innerHeight: 800,
        addEventListener: () => {},
        removeEventListener: () => {},
        matchMedia: () => ({ matches: false })
    };
    globalThis.CustomEvent = class CustomEvent {
        constructor(type, options = {}) { this.type = type; this.detail = options.detail; }
    };
    globalThis.document = {
        body: { classList: { add() {}, toggle() {}, contains: () => false } },
        documentElement: { classList: { add() {} } },
        querySelector: () => null,
        querySelectorAll: () => [],
        getElementById: () => null,
        addEventListener: () => {}
    };

    const { MultiView } = await import('../js/multiView.js');
    const { RemotePanel } = await import('../js/ui/remotePanel.js');

    RemotePanel.handleRemoteAction = async (action) => { calls.remote.push(action); };
    MultiView.handleTileAction = async (slotId, action) => { calls.tile.push([slotId, action]); };
    MultiView.setStatusSlot = (slotId) => { calls.status.push(slotId); MultiView.statusSlotId = slotId; };
    MultiView.setSideEnabled = (slotId, enabled) => { calls.side.push([slotId, enabled]); };
    MultiView.setSelectedLayoutMode = (mode) => { calls.layout.push(mode); };
    MultiView.setSlotVolume = (slotId, value) => { calls.volume.push([slotId, value]); return value; };
    MultiView.setSharedVolume = (value) => { calls.sharedVolume.push(value); MultiView.sharedVolume = value; };
    MultiView.isMuteAllActive = () => false;
    MultiView.isSlotAudible = (player) => !player.muted;
    MultiView.getPrimary = () => MultiView.slots.center.player;

    MultiView.statusSlotId = 'center';
    MultiView.slots.center.enabled = true;
    MultiView.slots.center.player = {
        channel: { providerId: 'iptv-org', channelId: 'CNN.us', name: 'CNN', countrycode: 'US' },
        playing: true, wantPlaying: true, muted: false, volume: 0.8, preparing: false
    };
    MultiView.slots.topLeft.enabled = true;
    MultiView.slots.topLeft.player = null;
});

test('allowed action focuses the slot then hits the remote handler', async () => {
    resetCalls();
    const { handleRemoteMessage, collectStateSnapshot } = await import('../js/remoteLink.js');
    const beforeSeq = collectStateSnapshot().seq;
    const result = await handleRemoteMessage(
        JSON.stringify({ v: 1, type: 'action', action: 'chan-up', slotId: 'topLeft' })
    );
    assert.equal(result.ok, true);
    assert.deepEqual(calls.status, ['topLeft']);
    assert.deepEqual(calls.remote, ['chan-up']);
    assert.equal(result.snapshot.seq, beforeSeq + 1);
    assert.equal(result.snapshot.statusSlotId, 'topLeft');
    assert.equal(result.snapshot.slots.center.name, 'CNN');
    assert.equal(result.snapshot.slots.center.key, 'iptv-org:CNN.us');
});

test('disallowed action is rejected without touching handlers', async () => {
    resetCalls();
    const { handleRemoteMessage } = await import('../js/remoteLink.js');
    const result = await handleRemoteMessage({ type: 'action', action: 'share-copy-stream' });
    assert.equal(result.ok, false);
    assert.deepEqual(calls.remote, []);
    assert.deepEqual(calls.tile, []);
});

test('global actions skip slot focusing', async () => {
    resetCalls();
    const { handleRemoteMessage } = await import('../js/remoteLink.js');
    await handleRemoteMessage({ type: 'action', action: 'mute-all', slotId: 'topLeft' });
    assert.deepEqual(calls.status, []);
    assert.deepEqual(calls.remote, ['mute-all']);
});

test('focus/screen/layout/volume messages route to MultiView', async () => {
    resetCalls();
    const { handleRemoteMessage } = await import('../js/remoteLink.js');
    await handleRemoteMessage({ type: 'focus', slotId: 'center' });
    await handleRemoteMessage({ type: 'screen', slotId: 'topRight', enabled: true });
    await handleRemoteMessage({ type: 'layout', mode: 'theatre-wide' });
    await handleRemoteMessage({ type: 'volume', value: 0.5, master: true });
    await handleRemoteMessage({ type: 'volume', value: 0.25, slotId: 'center' });
    assert.deepEqual(calls.status, ['center']);
    assert.deepEqual(calls.side, [['topRight', true]]);
    assert.deepEqual(calls.layout, ['theatre-wide']);
    assert.deepEqual(calls.sharedVolume, [0.5]);
    assert.deepEqual(calls.volume, [['center', 0.25]]);
});

test('snapshotSince returns null at the current seq', async () => {
    const { collectStateSnapshot, snapshotSince } = await import('../js/remoteLink.js');
    const snap = collectStateSnapshot();
    assert.equal(snapshotSince(snap.seq), null);
    assert.equal(snapshotSince(snap.seq - 1).seq, snap.seq);
});
