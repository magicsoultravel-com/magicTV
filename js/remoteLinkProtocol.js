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
 * TV-authoritative settings the phone may edit (settings patch messages).
 * Keys are wire names; the display side maps them to store setters
 * (see REMOTE_SETTINGS_APPLY in js/remoteLink.js). Phone-local cosmetic
 * settings (text size, tile width, theme…) are intentionally absent.
 */
export const REMOTE_SETTINGS_KEYS = new Set([
    'maxScreens', 'bufferSize', 'reattemptInterval', 'reattempts',
    'recentsCap', 'catalogLayout', 'chanSwitchMode',
    'swapTransition', 'catalogTransition', 'shutdownTransition',
    'headerMode', 'radioEnabled'
]);

/** Radio transport actions the phone may send (radio messages). */
export const REMOTE_RADIO_ACTIONS = new Set([
    'play', 'pause', 'toggle', 'stop', 'mute', 'unmute', 'toggle-mute',
    'station-up', 'station-down', 'favorite', 'volume'
]);

/** Channel-key shape: `provider:channelId` (provider ids are lowercase slugs). */
const CHANNEL_KEY_RE = /^[a-z0-9][a-z0-9_-]*:[^\s:'"<>&/]+$/i;

export function isChannelKey(value) {
    return typeof value === 'string' && value.length <= 200 && CHANNEL_KEY_RE.test(value);
}

/** Radio station key shape: `provider:stationId` (same slug rules). */
export function isStationKey(value) {
    return isChannelKey(value);
}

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
    if (msg.type === 'swap') {
        if (!isRemoteSlotId(msg.fromSlotId) || !isRemoteSlotId(msg.toSlotId)) return null;
        if (msg.fromSlotId === msg.toSlotId) return null;
        return { v: REMOTE_LINK_VERSION, type: 'swap', fromSlotId: msg.fromSlotId, toSlotId: msg.toSlotId };
    }
    if (msg.type === 'mosaic-play') {
        if (!Array.isArray(msg.channelKeys) || !msg.channelKeys.length || msg.channelKeys.length > 9) return null;
        if (!msg.channelKeys.every(isChannelKey)) return null;
        return { v: REMOTE_LINK_VERSION, type: 'mosaic-play', channelKeys: msg.channelKeys.slice() };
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
    if (msg.type === 'play') {
        if (!isChannelKey(msg.channelKey)) return null;
        const out = { v: REMOTE_LINK_VERSION, type: 'play', channelKey: msg.channelKey };
        if (msg.slotId !== undefined) {
            if (!isRemoteSlotId(msg.slotId)) return null;
            out.slotId = msg.slotId;
        }
        return out;
    }
    if (msg.type === 'favorite') {
        if (!isChannelKey(msg.channelKey)) return null;
        return { v: REMOTE_LINK_VERSION, type: 'favorite', channelKey: msg.channelKey };
    }
    if (msg.type === 'settings') {
        const patch = msg.patch;
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return null;
        const clean = {};
        for (const [key, value] of Object.entries(patch)) {
            if (!REMOTE_SETTINGS_KEYS.has(key)) continue;
            if (value === null || typeof value === 'object' || typeof value === 'undefined') continue;
            if (typeof value === 'string' && value.length > 64) continue;
            clean[key] = value;
        }
        if (!Object.keys(clean).length) return null;
        return { v: REMOTE_LINK_VERSION, type: 'settings', patch: clean };
    }
    if (msg.type === 'import-data') {
        // Phone forwards a parsed web user-data blob for TV-side merge.
        // Only the library slice is honored (see applyImportMessage);
        // replace mode is refused over the link (too destructive remotely).
        const payload = msg.payload;
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
        if (payload.format !== 'magictv-user-data') return null;
        return {
            v: REMOTE_LINK_VERSION,
            type: 'import-data',
            mode: msg.mode === 'replace' ? 'replace' : 'merge',
            payload
        };
    }
    if (msg.type === 'radio') {
        if (!REMOTE_RADIO_ACTIONS.has(msg.action)) return null;
        const out = { v: REMOTE_LINK_VERSION, type: 'radio', action: msg.action };
        if (msg.action === 'volume') {
            const value = Number(msg.value);
            if (!Number.isFinite(value)) return null;
            out.value = Math.max(0, Math.min(1, value));
        }
        if (msg.stationKey !== undefined) {
            if (!isStationKey(msg.stationKey)) return null;
            out.stationKey = msg.stationKey;
        }
        return out;
    }
    return null;
}

/** Coerce one library entry (favorite/recent) into the wire shape. */
export function normalizeLibraryEntry(raw) {
    const entry = raw && typeof raw === 'object' ? raw : {};
    return {
        key: typeof entry.key === 'string' ? entry.key : '',
        name: typeof entry.name === 'string' ? entry.name : '',
        logo: typeof entry.logo === 'string' ? entry.logo : '',
        country: typeof entry.country === 'string'
            ? entry.country
            : (typeof entry.countrycode === 'string' ? entry.countrycode : ''),
        at: Number.isFinite(Number(entry.at)) ? Number(entry.at) : 0
    };
}

/** Coerce an allowlisted settings object (drop unknown keys, cap strings). */
export function normalizeSettings(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const out = {};
    for (const key of REMOTE_SETTINGS_KEYS) {
        const value = src[key];
        if (value === undefined || value === null || typeof value === 'object') continue;
        out[key] = typeof value === 'string' ? value.slice(0, 64) : value;
    }
    return out;
}

/** Coerce the radio block of a snapshot (defensive; older TVs omit it). */
export function normalizeRadioSnapshot(raw) {
    const radio = raw && typeof raw === 'object' ? raw : {};
    const station = radio.station && typeof radio.station === 'object' ? radio.station : null;
    const volume = Number(radio.volume);
    return {
        station: station ? {
            key: typeof station.key === 'string' ? station.key : '',
            name: typeof station.name === 'string' ? station.name : '',
            favicon: typeof station.favicon === 'string' ? station.favicon : '',
            country: typeof station.country === 'string'
                ? station.country
                : (typeof station.countrycode === 'string' ? station.countrycode : '')
        } : null,
        playing: radio.playing === true,
        loading: radio.loading === true,
        loadPhase: typeof radio.loadPhase === 'string' ? radio.loadPhase : 'idle',
        muted: radio.muted === true,
        volume: Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 0.85,
        error: typeof radio.error === 'string' ? radio.error : '',
        favorite: radio.favorite === true,
        enabled: radio.enabled !== false
    };
}

/** Coerce the cast block (unified cast core snapshot, may be absent). */
export function normalizeCastSnapshot(raw) {
    const cast = raw && typeof raw === 'object' ? raw : {};
    const owner = cast.owner && typeof cast.owner === 'object' ? cast.owner : null;
    const volume = Number(cast.volume);
    return {
        active: cast.active === true || cast.isCasting === true,
        owner: owner?.kind || owner?.type || (typeof cast.owner === 'string' ? cast.owner : ''),
        slotId: isRemoteSlotId(cast.slotId || cast.castActiveSlotId)
            ? (cast.slotId || cast.castActiveSlotId)
            : '',
        playing: cast.playing === true,
        volume: Number.isFinite(volume) ? Math.max(0, Math.min(1, volume)) : 0,
        deviceName: typeof cast.deviceName === 'string' ? cast.deviceName : ''
    };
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
        favorites: Array.isArray(snap.favorites)
            ? snap.favorites.map(normalizeLibraryEntry).filter((e) => e.key)
            : [],
        recents: Array.isArray(snap.recents)
            ? snap.recents.map(normalizeLibraryEntry).filter((e) => e.key)
            : [],
        settings: normalizeSettings(snap.settings),
        radio: normalizeRadioSnapshot(snap.radio),
        guideOpen: snap.guideOpen === true,
        cast: normalizeCastSnapshot(snap.cast),
        slots
    };
}
