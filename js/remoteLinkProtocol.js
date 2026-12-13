/**
 * Phone-remote ↔ TV-display link protocol (pure helpers, no DOM).
 *
 * The phone APK runs this same web app in `role=remote`; the TV APK runs it in
 * `role=display`. Phone key presses travel as JSON messages whose `action`
 * strings are the app's existing `data-remote-action` values, so the TV side
 * dispatches them through the very same handlers a local click would hit
 * (`RemotePanel.handleRemoteAction` → `MultiView.handleTileAction`).
 *
 * Transport (implemented in the Android shells, see docs/ANDROID_REMOTE.md):
 *   phone  --POST /action {v,type:"action",action,slotId?,token}-->  TV
 *   phone  --GET  /state?since=<seq>&token=…  (long-poll)--------->  TV
 *   TV     replies with a state snapshot (slots, focused slot, seq).
 * Pairing: TV shows a 6-digit PIN; phone POSTs /pair {pin} once and stores
 * the returned token. Every message carries `v` so a newer phone can talk to
 * an older TV (unknown actions are rejected by the allowlist, never crash it).
 */

export const REMOTE_LINK_VERSION = 1;

/** Layout modes the phone layout picker may ask the TV to apply. */
export const REMOTE_LAYOUT_MODES = new Set([
    'grid-h', 'grid-v', 'butterfly', 'theatre', 'theatre-wide'
]);

/**
 * Actions a paired phone may send. Mirrors the `data-remote-action` values in
 * index.html plus the tile actions they fall through to. Deliberately excludes
 * clipboard/share helpers that only make sense on the device showing the UI
 * (share-copy-*) and picker-only toggles handled by the phone's own DOM.
 */
export const REMOTE_ACTIONS = new Set([
    'chan-up', 'chan-down', 'chan-prev', 'chan-next',
    'vol-up', 'vol-down',
    'play', 'stop', 'stop-play', 'mute',
    'play-all', 'stop-all', 'mute-all', 'mute-solo',
    'fav', 'rotate', 'pip', 'fullscreen', 'cast',
    'swap', 'swap-unmute', 'dismiss', 'reset',
    'guide-toggle', 'radio-toggle', 'power-off',
    'yt-prev', 'yt-next', 'yt-queue',
    'tv-travel-off', 'tv-travel-quick', 'tv-travel-slow', 'tv-travel-random'
]);

/** Digit keys (`digit-0`…`digit-9`) are buffered TV-side like local presses. */
export function isDigitAction(action) {
    return typeof action === 'string' && /^digit-\d$/.test(action);
}

export function isAllowedRemoteAction(action) {
    return REMOTE_ACTIONS.has(action) || isDigitAction(action);
}

/** Slot ids in TV-number order (mirrors js/mosaic/constants.js SLOT_IDS). */
export const REMOTE_SLOT_IDS = [
    'topLeft', 'center', 'topRight',
    'bottomLeft', 'bottomRight', 'bottomCenter',
    'topCenter', 'midLeft', 'midRight'
];

export function isRemoteSlotId(slotId) {
    return REMOTE_SLOT_IDS.includes(slotId);
}

/**
 * Parse the app role from a query string (`?role=display|remote`).
 * Absent/unknown role = standalone web app (the pre-Android behaviour).
 * @param {string} [search]
 * @returns {'display' | 'remote' | null}
 */
export function parseAppRole(search) {
    if (typeof search !== 'string' || !search) return null;
    try {
        const role = new URLSearchParams(search).get('role');
        return role === 'display' || role === 'remote' ? role : null;
    } catch {
        return null;
    }
}

/**
 * Parse link endpoint params the Android shell puts on the URL
 * (`?linkHost=192.168.1.50&linkPort=8765`).
 * @param {string} [search]
 * @returns {{ host: string, port: number } | null}
 */
export function parseLinkEndpoint(search) {
    if (typeof search !== 'string' || !search) return null;
    try {
        const params = new URLSearchParams(search);
        const host = (params.get('linkHost') || '').trim();
        const port = Number(params.get('linkPort'));
        if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
        return { host, port };
    } catch {
        return null;
    }
}

/** Build a phone→TV action message. */
export function createActionMessage(action, { slotId = null } = {}) {
    const msg = { v: REMOTE_LINK_VERSION, type: 'action', action };
    if (slotId) msg.slotId = slotId;
    return msg;
}


/**
 * Validate + normalize an incoming phone→TV message.
 * @param {unknown} raw parsed JSON value (or JSON string)
 * @returns {object | null} normalized message, or null when malformed/disallowed
 */
export function parseRemoteMessage(raw) {
    let msg = raw;
    if (typeof raw === 'string') {
        try { msg = JSON.parse(raw); } catch { return null; }
    }
    if (!msg || typeof msg !== 'object') return null;
    if (msg.v !== undefined && msg.v !== REMOTE_LINK_VERSION) return null;

    if (msg.type === 'action') {
        if (!isAllowedRemoteAction(msg.action)) return null;
        const out = { v: REMOTE_LINK_VERSION, type: 'action', action: msg.action };
        if (msg.slotId !== undefined) {
            if (!isRemoteSlotId(msg.slotId)) return null;
            out.slotId = msg.slotId;
        }
        return out;
    }
    if (msg.type === 'focus') {
        if (!isRemoteSlotId(msg.slotId)) return null;
        return { v: REMOTE_LINK_VERSION, type: 'focus', slotId: msg.slotId };
    }
    if (msg.type === 'screen') {
        if (!isRemoteSlotId(msg.slotId)) return null;
        return { v: REMOTE_LINK_VERSION, type: 'screen', slotId: msg.slotId, enabled: msg.enabled === true };
    }
    if (msg.type === 'screen-add') {
        return { v: REMOTE_LINK_VERSION, type: 'screen-add' };
    }
    if (msg.type === 'layout') {
        if (!REMOTE_LAYOUT_MODES.has(msg.mode)) return null;
        return { v: REMOTE_LINK_VERSION, type: 'layout', mode: msg.mode };
    }
    if (msg.type === 'volume') {
        const value = Number(msg.value);
        if (!Number.isFinite(value)) return null;
        const out = {
            v: REMOTE_LINK_VERSION,
            type: 'volume',
            value: Math.max(0, Math.min(1, value)),
            master: msg.master === true
        };
        if (msg.slotId !== undefined) {
            if (!isRemoteSlotId(msg.slotId)) return null;
            out.slotId = msg.slotId;
        }
        return out;
    }
    return null;
}

/** Coerce one slot entry of a TV state snapshot into the wire shape. */
export function normalizeSlotSnapshot(raw) {
    const slot = raw && typeof raw === 'object' ? raw : {};
    const volume = Number(slot.volume);
    return {
        enabled: slot.enabled === true,
        key: typeof slot.key === 'string' ? slot.key : '',
        name: typeof slot.name === 'string' ? slot.name : '',
        country: typeof slot.country === 'string' ? slot.country : '',
        label: typeof slot.label === 'string' ? slot.label : '',
        playing: slot.playing === true,
        wantPlaying: slot.wantPlaying === true,
        muted: slot.muted === true,
        volume: Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 1,
        preparing: slot.preparing === true,
        favorite: slot.favorite === true
    };
}

/**
 * Validate a TV→phone state snapshot (defensive: older/newer TVs may omit
 * fields; the phone renders blanks rather than breaking).
 * @param {unknown} raw
 * @returns {object | null}
 */
export function parseStateSnapshot(raw) {
    let snap = raw;
    if (typeof raw === 'string') {
        try { snap = JSON.parse(raw); } catch { return null; }
    }
    if (!snap || typeof snap !== 'object' || typeof snap.slots !== 'object' || !snap.slots) return null;
    const slots = {};
    for (const slotId of REMOTE_SLOT_IDS) {
        if (snap.slots[slotId]) slots[slotId] = normalizeSlotSnapshot(snap.slots[slotId]);
    }
    const masterVolume = Number(snap.masterVolume);
    return {
        v: typeof snap.v === 'number' ? snap.v : REMOTE_LINK_VERSION,
        type: 'state',
        seq: Number.isFinite(Number(snap.seq)) ? Number(snap.seq) : 0,
        appVersion: typeof snap.appVersion === 'string' ? snap.appVersion : '',
        statusSlotId: isRemoteSlotId(snap.statusSlotId) ? snap.statusSlotId : 'center',
        masterVolume: Number.isFinite(masterVolume) ? Math.max(0, Math.min(1, masterVolume)) : 0.85,
        muteAll: snap.muteAll === true,
        // TV-side screen cap (Max TVs setting, 1–9); drives the phone's "+".
        maxScreens: Number.isFinite(Number(snap.maxScreens))
            ? Math.max(1, Math.min(9, Math.round(Number(snap.maxScreens))))
            : 6,
        slots
    };
}
