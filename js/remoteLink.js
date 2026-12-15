/**
 * Phone-remote ↔ TV-display bridge (role-gated, see js/remoteLinkProtocol.js).
 *
 * - role=display (TV APK): exposes "handle a phone message" entry points the
 *   native shell drives. The shell's local HTTP server is the transport; the
 *   JS side owns semantics: validate → apply to MultiView/RemotePanel → bump
 *   sequence → hand the new snapshot back to the shell via the
 *   `MagicTvLink` JavascriptInterface (or answer the poll directly).
 * - role=remote (phone APK): intercepts clicks on `[data-remote-action]`
 *   (capture phase, so the local handlers — which would no-op against an
 *   empty local mosaic — never run), POSTs them to the TV, long-polls
 *   `/state`, and mirrors the returned snapshot onto the phone's remote
 *   panel (play/mute glyphs, channel bar, volume dials, screen strip)
 *   by feeding the snapshot through the same sync helpers the display uses.
 *
 * Everything shell-specific (where the TV is, how pairing is stored) comes
 * from URL params (`linkHost`, `linkPort`) injected by the Android shells,
 * localStorage, or the `MagicTvNative` bridge when present.
 */
import { MultiView, SLOT_SCREEN_LABELS } from './multiView.js';
import { RemotePanel } from './ui/remotePanel.js';
import { TvProviderRegistry } from './tvProviders/registry.js';
import { channelKey, parseChannelKey } from './tvProviders/channelShape.js';
import { FavoritesRecents } from './storage/favoritesRecents.js';
import { SettingsStore } from './storage/settingsStore.js';
import { RadioPlayer } from './radio/radioPlayer.js';
import { navigateStation } from './radio/stationNav.js';
import { GuidePanel } from './ui/guidePanel.js';
import { buildCastStateSnapshot } from './cast/chromecastManager.js';
import { savePlayerState } from './storage/playerState.js';
import {
    parseUserDataImport, summarizeUserData, applyUserDataMergeLibrary, applyUserDataReplace
} from './storage/userDataExport.js';
import { countryFlagEmoji, el, queryAllInApp } from './tvUtils.js';
import {
    isRemoteSlotId, parseAppRole, parseLinkEndpoint, parseRemoteMessage,
    parseStateSnapshot, createActionMessage, REMOTE_LINK_VERSION
} from './remoteLinkProtocol.js';

export { parseAppRole, parseLinkEndpoint } from './remoteLinkProtocol.js';

const TOKEN_KEY = 'magictv_remote_token_v1';
const HOST_KEY = 'magictv_remote_host_v1';
const PORT_KEY = 'magictv_remote_port_v1';
const LONG_POLL_TIMEOUT_MS = 25000;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 15000;

// Actions whose local press also opens a DOM tray on the phone (numpad /
// share / travel / layout pickers are wired separately by RemotePanel).
// The phone must still forward the *options'* actions, plus play/stop/mute
// family normally — interception below handles every [data-remote-action].
const SLOT_SCOPED_ACTIONS = new Set([
    'play', 'stop', 'stop-play', 'mute', 'swap', 'swap-unmute', 'dismiss',
    'yt-prev', 'yt-next', 'yt-queue', 'fav'
]);

function safeStorage() {
    try { return typeof localStorage !== 'undefined' ? localStorage : null; } catch { return null; }
}

function readStored(key) {
    try { return safeStorage()?.getItem(key) ?? ''; } catch { return ''; }
}

function writeStored(key, value) {
    try {
        const store = safeStorage();
        if (value) store?.setItem(key, String(value));
        else store?.removeItem(key);
    } catch { /* private mode — link just won't persist */ }
}

function nativeBridge() {
    if (typeof window === 'undefined') return null;
    return window.MagicTvNative ?? null;
}

/** Current app role from the URL (Android shells append ?role=…). */
export function currentAppRole(search = (typeof location !== 'undefined' ? location.search : '')) {
    return parseAppRole(search);
}

// ---------------------------------------------------------------------------
// Display side (TV): snapshot collection + message handling
// ---------------------------------------------------------------------------

let displaySeq = 0;
let displayDeps = null;

function collectSlotSnapshot(slotId) {
    const slot = MultiView.slots?.[slotId];
    const player = slot?.player || (slotId === 'center' ? MultiView.getPrimary?.() : null);
    const channel = player?.channel;
    let favorite = false;
    try { favorite = Boolean(channel && FavoritesRecents.isFavorite(channel)); } catch { favorite = false; }
    return {
        enabled: slotId === 'center' ? true : slot?.enabled === true,
        key: channel ? channelKey(channel) : '',
        name: channel?.name || '',
        country: channel?.countrycode || '',
        label: SLOT_SCREEN_LABELS?.[slotId] || '',
        playing: player?.playing === true,
        wantPlaying: player?.wantPlaying === true || player?.playing === true,
        muted: player ? !(MultiView.isSlotAudible?.(player) ?? !player.muted) : false,
        volume: Number.isFinite(player?.volume) ? player.volume : 1,
        preparing: player?.preparing === true,
        favorite
    };
}

/** TV-authoritative library entries (favorites/recents) for the snapshot. */
function collectLibrarySnapshot() {
    const toEntry = (e) => ({
        key: e?.key || '',
        name: e?.name || '',
        logo: e?.logo || '',
        country: e?.countrycode || e?.country || '',
        at: Number.isFinite(e?.at) ? e.at : 0
    });
    let favorites = [];
    let recents = [];
    try { favorites = (FavoritesRecents.getFavoritesMeta?.() || []).map(toEntry); } catch { favorites = []; }
    try { recents = (FavoritesRecents.getRecentsMeta?.() || []).map(toEntry); } catch { recents = []; }
    return { favorites, recents };
}

/** Allowlisted TV settings echoed back so the phone panel shows truth. */
export function collectRemoteSettings() {
    const safe = (fn, fallback) => { try { return fn(); } catch { return fallback; } };
    return {
        maxScreens: safe(() => MultiView.getMaxMosaicSlots?.() ?? 6, 6),
        bufferSize: safe(() => MultiView.getBufferSize?.() ?? 30, 30),
        reattemptInterval: safe(() => MultiView.getReattemptInterval?.() ?? 9, 9),
        reattempts: safe(() => MultiView.getReattempts?.() ?? 5, 5),
        recentsCap: safe(() => SettingsStore.getRecentsCap?.() ?? 100, 100),
        catalogLayout: safe(() => SettingsStore.getCatalogLayout?.() ?? 'tiles', 'tiles'),
        chanSwitchMode: safe(() => SettingsStore.getChanSwitchMode?.() ?? 'classic', 'classic'),
        swapTransition: safe(() => SettingsStore.getSwapTransition?.() ?? 'instant', 'instant'),
        catalogTransition: safe(() => SettingsStore.getCatalogTransition?.() ?? 'instant', 'instant'),
        shutdownTransition: safe(() => SettingsStore.getShutdownTransition?.() ?? 'power', 'power'),
        headerMode: safe(() => SettingsStore.getHeaderMode?.() ?? 'colorMark', 'colorMark'),
        radioEnabled: safe(() => SettingsStore.getRadioEnabled?.() ?? false, false)
    };
}

/** Radio block of the snapshot (station + transport state). */
function collectRadioSnapshot() {
    const station = RadioPlayer.station;
    let favorite = false;
    try { favorite = Boolean(station && RadioPlayer.isFavorite(station)); } catch { favorite = false; }
    return {
        station: station ? {
            key: channelKey(station) || station.stationuuid || '',
            name: station.name || '',
            favicon: station.favicon || '',
            country: station.countrycode || station.country || ''
        } : null,
        playing: RadioPlayer.playing === true,
        loading: RadioPlayer.loading === true,
        loadPhase: RadioPlayer.loadPhase || 'idle',
        muted: RadioPlayer.muted === true,
        volume: Number.isFinite(RadioPlayer.volume) ? RadioPlayer.volume : 0.85,
        error: typeof RadioPlayer.error === 'string' ? RadioPlayer.error : '',
        favorite,
        enabled: SettingsStore.getRadioEnabled?.() ?? false
    };
}

/** Build the wire snapshot the phone renders (and long-polls for). */
export function collectStateSnapshot() {
    const slots = {};
    for (const slotId of Object.keys(MultiView.slots || {})) {
        if (isRemoteSlotId(slotId)) slots[slotId] = collectSlotSnapshot(slotId);
    }
    const library = collectLibrarySnapshot();
    return {
        v: REMOTE_LINK_VERSION,
        type: 'state',
        seq: displaySeq,
        appVersion: typeof displayDeps?.appVersion === 'string' ? displayDeps.appVersion : '',
        statusSlotId: MultiView.statusSlotId || 'center',
        masterVolume: MultiView.sharedVolume ?? 0.85,
        muteAll: MultiView.isMuteAllActive?.() ?? false,
        maxScreens: MultiView.getMaxMosaicSlots?.() ?? 6,
        favorites: library.favorites,
        recents: library.recents,
        settings: collectRemoteSettings(),
        radio: collectRadioSnapshot(),
        guideOpen: (() => { try { return GuidePanel.isVisible?.() === true; } catch { return false; } })(),
        cast: (() => { try { return buildCastStateSnapshot(); } catch { return null; } })(),
        slots
    };
}

function notifyStateChanged() {
    displaySeq += 1;
    const snapshot = collectStateSnapshot();
    try { nativeBridge()?.onRemoteStateChanged?.(JSON.stringify(snapshot)); } catch { /* shell not ready */ }
    return snapshot;
}

/**
 * Apply one already-validated phone message on the TV (display side).
 * `focus`/`screen`/`layout`/`volume` go straight to MultiView; `action`
 * focuses the requested slot first so `handleRemoteAction` (which reads
 * `MultiView.statusSlotId`) behaves exactly like a local remote press.
 * @param {object} msg output of parseRemoteMessage()
 * @returns {Promise<object>} fresh state snapshot after applying
 */
export async function applyRemoteMessage(msg) {
    if (!msg || typeof msg !== 'object') return collectStateSnapshot();

    if (msg.type === 'focus') {
        if (MultiView.slots?.[msg.slotId]?.enabled || msg.slotId === 'center') {
            MultiView.setStatusSlot?.(msg.slotId);
        }
    } else if (msg.type === 'screen') {
        if (msg.slotId === 'center') {
            // TV 1 is permanent.
        } else if (msg.enabled === true) {
            MultiView.setSideEnabled?.(msg.slotId, true);
        } else {
            MultiView.removeScreen?.(msg.slotId);
        }
    } else if (msg.type === 'screen-add') {
        MultiView.addNextScreen?.();
    } else if (msg.type === 'swap') {
        await MultiView.swapSlotChannels?.(msg.fromSlotId, msg.toSlotId).catch(() => {});
    } else if (msg.type === 'mosaic-play') {
        await applyMosaicPlayMessage(msg.channelKeys);
    } else if (msg.type === 'layout') {
        MultiView.setSelectedLayoutMode?.(msg.mode);
    } else if (msg.type === 'volume') {
        if (msg.master) {
            MultiView.setSharedVolume?.(msg.value);
        } else {
            MultiView.setSlotVolume?.(msg.slotId || MultiView.statusSlotId || 'center', msg.value);
        }
    } else if (msg.type === 'action') {
        const global = ['play-all', 'stop-all', 'mute-all', 'power-off'].includes(msg.action);
        if (msg.slotId && !global && (MultiView.slots?.[msg.slotId]?.enabled || msg.slotId === 'center')) {
            MultiView.setStatusSlot?.(msg.slotId);
        }
        await RemotePanel.handleRemoteAction(msg.action);
    } else if (msg.type === 'play') {
        await applyPlayMessage(msg);
    } else if (msg.type === 'favorite') {
        await applyFavoriteMessage(msg.channelKey);
    } else if (msg.type === 'settings') {
        applySettingsPatch(msg.patch);
    } else if (msg.type === 'import-data') {
        applyImportMessage(msg);
    } else if (msg.type === 'radio') {
        await applyRadioMessage(msg);
    }

    return notifyStateChanged();
}

/**
 * Phone picked a channel: resolve it through the TV's provider (same path
 * as share deep links) and play on the requested/focused slot.
 */
async function applyPlayMessage(msg) {
    const parsed = parseChannelKey(msg.channelKey);
    if (!parsed) return;
    const channel = await TvProviderRegistry.getChannel(parsed).catch(() => null);
    if (!channel?.url_resolved && !channel?.url) return;
    let slotId = msg.slotId || MultiView.statusSlotId || 'center';
    if (slotId !== 'center' && !MultiView.slots?.[slotId]?.enabled) slotId = MultiView.statusSlotId || 'center';
    MultiView.setStatusSlot?.(slotId);
    await MultiView.playOnSlot(slotId, channel).catch(() => {});
}

/** Phone asked to play several channels across the mosaic (batch). */
async function applyMosaicPlayMessage(keys) {
    const channels = [];
    for (const key of keys || []) {
        const parsed = parseChannelKey(key);
        if (!parsed) continue;
        const ch = await TvProviderRegistry.getChannel(parsed).catch(() => null);
        if (ch?.url_resolved || ch?.url) channels.push(ch);
    }
    if (channels.length) await MultiView.playChannelsOnMosaic?.(channels).catch(() => {});
}

/** Phone toggled a favorite: TV library is authoritative. */
async function applyFavoriteMessage(key) {
    const parsed = parseChannelKey(key);
    if (!parsed) return;
    const existing = (FavoritesRecents.getFavorites() || []).includes(key);
    if (existing) {
        const channel = await TvProviderRegistry.getChannel(parsed).catch(() => null);
        FavoritesRecents.toggleFavorite(channel || { ...parsed, providerId: parsed.providerId, channelId: parsed.channelId });
        return;
    }
    const channel = await TvProviderRegistry.getChannel(parsed).catch(() => null);
    if (channel) FavoritesRecents.toggleFavorite(channel);
}

/** Allowlisted settings patch → store setters (TV-side only). */
export function applySettingsPatch(patch) {
    if (!patch || typeof patch !== 'object') return;
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null);
    if ('maxScreens' in patch && num(patch.maxScreens) !== null) {
        MultiView.setMaxMosaicSlots?.(num(patch.maxScreens));
        SettingsStore.setMaxMosaicSlots?.(num(patch.maxScreens));
    }
    if ('bufferSize' in patch && num(patch.bufferSize) !== null) MultiView.setBufferSize?.(num(patch.bufferSize));
    if ('reattemptInterval' in patch && num(patch.reattemptInterval) !== null) MultiView.setReattemptInterval?.(num(patch.reattemptInterval));
    if ('reattempts' in patch && num(patch.reattempts) !== null) MultiView.setReattempts?.(num(patch.reattempts));
    if ('recentsCap' in patch && num(patch.recentsCap) !== null) SettingsStore.setRecentsCap?.(num(patch.recentsCap));
    if ('catalogLayout' in patch && typeof patch.catalogLayout === 'string') SettingsStore.setCatalogLayout?.(patch.catalogLayout);
    if ('chanSwitchMode' in patch && typeof patch.chanSwitchMode === 'string') SettingsStore.setChanSwitchMode?.(patch.chanSwitchMode);
    if ('swapTransition' in patch && typeof patch.swapTransition === 'string') SettingsStore.setSwapTransition?.(patch.swapTransition);
    if ('catalogTransition' in patch && typeof patch.catalogTransition === 'string') SettingsStore.setCatalogTransition?.(patch.catalogTransition);
    if ('shutdownTransition' in patch && typeof patch.shutdownTransition === 'string') SettingsStore.setShutdownTransition?.(patch.shutdownTransition);
    if ('headerMode' in patch && typeof patch.headerMode === 'string') SettingsStore.setHeaderMode?.(patch.headerMode);
    if ('radioEnabled' in patch) SettingsStore.setRadioEnabled?.(patch.radioEnabled === true);
    MultiView.syncSettingsToggles?.();
}

/**
 * Phone-imported user-data blob arriving at the TV.
 * Merge (default): union library slice into the TV's own store via the
 * existing web merge — favorites/folders/recents/hidden/visited/watch-stats
 * + radio library. Phone-local cosmetic state is never in the forwarded
 * payload (phone builds it from parseUserDataImport of the file itself).
 * Replace is honored only here on the TV side itself via Settings UI;
 * over the link we still merge (remote destructive ops are refused).
 */
export function applyImportMessage(msg) {
    const payload = msg?.payload;
    if (!payload || typeof payload !== 'object') return;
    try {
        // Re-validate through the web parser (throws on bad format/version).
        parseUserDataImport(JSON.stringify(payload));
    } catch { return; }
    try {
        applyUserDataMergeLibrary(payload);
    } catch { /* quota etc. — snapshot still echoes current library */ }
    try { MultiView.getPrimary?.()?.emitState?.(); } catch { /* ignore */ }
}

/**
 * Phone side: import a web-exported user-data JSON file.
 * Applies locally (merge default) and forwards the same parsed payload to
 * the TV for merge, so channels/favorites land on both devices.
 */
export async function importUserDataFromText(text, { mode = 'merge' } = {}) {
    const payload = parseUserDataImport(text);
    const summary = summarizeUserData(payload);
    if (mode === 'replace') applyUserDataReplace(payload);
    else applyUserDataMergeLibrary(payload);
    lastLibrarySignature = '';
    try {
        await sendRemoteMessage(
            { v: REMOTE_LINK_VERSION, type: 'import-data', mode: 'merge', payload },
            { optimistic: () => optimisticTuning('Importing to TV…') }
        );
    } catch { /* TV offline — local import still stands */ }
    return summary;
}

/** Radio transport from the phone's radio page / radio catalog. */
async function applyRadioMessage(msg) {
    switch (msg.action) {
        case 'play':
            if (msg.stationKey) await RadioPlayer.playStation(msg.stationKey).catch(() => {});
            else await RadioPlayer.play().catch(() => {});
            break;
        case 'pause': RadioPlayer.pause(); break;
        case 'toggle': await RadioPlayer.togglePlay().catch(() => {}); break;
        case 'stop': RadioPlayer.stop(); break;
        case 'mute': RadioPlayer.mute(); break;
        case 'unmute': RadioPlayer.unmute(); break;
        case 'toggle-mute': RadioPlayer.toggleMute(); break;
        case 'station-up': await navigateStation('up').catch(() => {}); break;
        case 'station-down': await navigateStation('down').catch(() => {}); break;
        case 'favorite': {
            const target = msg.stationKey || RadioPlayer.station;
            if (target) RadioPlayer.toggleFavorite(target);
            break;
        }
        case 'volume':
            if (Number.isFinite(msg.value)) RadioPlayer.setVolume(msg.value);
            break;
        default: break;
    }
}

/**
 * Display-side entry point for the native shell: raw JSON in →
 * `{ ok, snapshot }` out. Malformed/disallowed input is rejected without
 * touching the app (the shell maps `ok:false` to HTTP 400).
 */
export async function handleRemoteMessage(raw) {
    const msg = parseRemoteMessage(raw);
    if (!msg) return { ok: false, snapshot: collectStateSnapshot() };
    const snapshot = await applyRemoteMessage(msg);
    return { ok: true, snapshot };
}

/** Long-poll helper for the shell: snapshot once `seq` has moved past `since`. */
export function snapshotSince(since) {
    const seq = Number(since);
    if (!Number.isFinite(seq) || seq !== displaySeq) return collectStateSnapshot();
    return null;
}

export function currentDisplaySeq() {
    return displaySeq;
}

/**
 * Display-role init: remember deps, broadcast a snapshot whenever player
 * state changes (`tv:state_changed` is emitted by every TvPlayer action),
 * and register the shell-facing entry points.
 */
/** Native shell may set the real APK version (snapshot `appVersion`). */
export function setDisplayAppVersion(version) {
    if (displayDeps && typeof version === 'string' && version) {
        displayDeps.appVersion = version;
    }
}

export function initDisplayLink(deps = {}) {
    if (displayDeps) return displayDeps;
    displayDeps = { appVersion: typeof deps.appVersion === 'string' ? deps.appVersion : '' };
    if (typeof window !== 'undefined') {
        window.MagicTvRemoteLink = {
            // Native shell round-trip: POST /action waits for this promise.
            // requestId (set by Kotlin) selects the per-request lane; the
            // "async" flag (set by slow phone sends) skips the wait entirely.
            handleRemoteMessage: (raw, requestId = '') => handleRemoteMessage(raw).then((result) => {
                try {
                    const bridge = nativeBridge();
                    if (typeof bridge?.onActionResult === 'function') {
                        bridge.onActionResult(
                            String(requestId || ''),
                            result.ok === true,
                            JSON.stringify(result.snapshot)
                        );
                    }
                } catch { /* shell gone — HTTP side times out gracefully */ }
                return result;
            }),
            getStateSnapshot: () => JSON.stringify(collectStateSnapshot()),
            getSeq: () => displaySeq,
            version: REMOTE_LINK_VERSION
        };
        window.addEventListener('tv:state_changed', () => { notifyStateChanged(); });
        window.addEventListener('radio:state_changed', () => { notifyStateChanged(); });
        window.addEventListener('cast:state_changed', () => { notifyStateChanged(); });
    }
    notifyStateChanged();
    return displayDeps;
}


// ---------------------------------------------------------------------------
// Remote side (phone): transport, click interception, snapshot rendering
// ---------------------------------------------------------------------------

let remoteState = null; // { seq, retryMs, stopped, timer }
let remoteClickBound = false;

function linkBaseUrl() {
    const fromUrl = parseLinkEndpoint(typeof location !== 'undefined' ? location.search : '');
    if (fromUrl) return `http://${fromUrl.host}:${fromUrl.port}`;
    const host = readStored(HOST_KEY);
    const port = Number(readStored(PORT_KEY));
    if (host && port > 0) return `http://${host}:${port}`;
    const bridge = nativeBridge();
    if (typeof bridge?.getLinkBaseUrl === 'function') {
        try {
            const value = bridge.getLinkBaseUrl();
            if (typeof value === 'string' && value) return value.replace(/\/$/, '');
        } catch { /* fall through */ }
    }
    return '';
}

/** Remember the TV endpoint (called by the shell bridge / pairing UI). */
export function setLinkEndpoint(host, port) {
    writeStored(HOST_KEY, host || '');
    writeStored(PORT_KEY, Number(port) > 0 ? String(port) : '');
    if (remoteState) remoteState.seq = -1;
}

export function getLinkToken() {
    return readStored(TOKEN_KEY);
}

export function setLinkToken(token) {
    writeStored(TOKEN_KEY, token || '');
}

export function isRemoteConnected() {
    return Boolean(remoteState?.connected);
}

async function linkFetch(path, { method = 'GET', body = null, timeoutMs = 0 } = {}) {
    const base = linkBaseUrl();
    if (!base) throw new Error('No TV linked');
    const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const timer = controller && timeoutMs > 0
        ? setTimeout(() => controller.abort(), timeoutMs)
        : null;
    try {
        const headers = { 'Content-Type': 'application/json' };
        const token = getLinkToken();
        if (token) headers['X-MagicTv-Token'] = token;
        const res = await fetch(`${base}${path}`, {
            method,
            headers,
            body: body === null ? undefined : JSON.stringify(body),
            signal: controller?.signal
        });
        if (res.status === 401 || res.status === 403) {
            const err = new Error('TV pairing rejected');
            err.code = 'unauthorized';
            throw err;
        }
        if (res.status === 409 || res.status === 504) {
            const err = new Error('TV busy');
            err.code = 'busy';
            throw err;
        }
        if (!res.ok) throw new Error(`TV link HTTP ${res.status}`);
        return await res.json().catch(() => ({}));
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/** Fast actions answer synchronously; slow ones are accepted async (202). */
export const FAST_ACTION_MS = 3000;
export const SLOW_ACTION_MS = 15000;

const FAST_TYPES = new Set(['focus', 'screen', 'screen-add', 'layout', 'volume', 'favorite', 'settings']);
const FAST_ACTIONS = new Set([
    'play', 'pause', 'stop', 'mute', 'mute-all', 'play-all', 'stop-all',
    'vol-up', 'vol-down', 'fav', 'yt-prev', 'yt-next'
]);

export function isFastMessage(msg) {
    if (!msg || typeof msg !== 'object') return false;
    if (msg.type === 'action') {
        return FAST_ACTIONS.has(msg.action) || isDigitLike(msg.action);
    }
    if (msg.type === 'radio') {
        return msg.action !== 'play' && msg.action !== 'station-up' && msg.action !== 'station-down';
    }
    if (msg.type === 'mosaic-play' || msg.type === 'swap' || msg.type === 'import-data') return false;
    return FAST_TYPES.has(msg.type);
}

function isDigitLike(action) {
    return typeof action === 'string' && /^digit-\d$/.test(action);
}

function reasonFor(msg) {
    return msg?.type === 'action' ? msg.action : (msg?.type || 'message');
}

/**
 * Send one validated message to the TV.
 *
 * Fast messages wait (short timeout) for the TV's post-action snapshot.
 * Slow messages (channel resolve/play, rotate/swap, station scan) use the
 * long timeout but surface an optimistic "Tuning…" state immediately;
 * the authoritative snapshot still arrives via the long-poll loop.
 * A single automatic retry covers transient socket aborts on fast paths.
 */
export async function sendRemoteMessage(msg, { optimistic = null } = {}) {
    const fast = isFastMessage(msg);
    if (optimistic) optimistic();
    // Slow ops tell Kotlin to accept immediately (202) instead of holding
    // the socket for the whole transition; state lands via long-poll.
    const wireMsg = fast ? msg : { ...msg, async: true };
    const timeoutMs = fast ? FAST_ACTION_MS : SLOW_ACTION_MS;
    let lastErr = null;
    for (let attempt = 0; attempt < (fast ? 2 : 1); attempt++) {
        try {
            const data = await linkFetch('/action', { method: 'POST', body: wireMsg, timeoutMs });
            const snap = parseStateSnapshot(data?.snapshot ?? data);
            if (snap) applyRemoteSnapshot(snap);
            return snap;
        } catch (err) {
            lastErr = err;
            if (err?.code === 'busy') {
                setRemoteStatus(`TV busy — ${reasonFor(msg)} queued`, false);
                wakeRemoteLink();
                return null;
            }
            if (err?.code === 'unauthorized') throw err;
            if (attempt === 0 && fast) continue;
        }
    }
    throw lastErr || new Error('TV link failed');
}

/** Optimistic channel-bar feedback while a slow play is in flight. */
function optimisticTuning(label = 'Tuning…') {
    const bar = el('remote-channel-bar');
    const nameEl = el('remote-channel-name');
    if (bar) bar.classList.remove('is-hidden');
    if (nameEl) nameEl.textContent = label;
    setRemoteStatus('Working on TV…', false);
}

/** Pair with the TV using the 6-digit PIN shown on its screen. */
export async function pairWithPin(pin) {
    const clean = String(pin || '').replace(/\D/g, '');
    if (clean.length !== 6) throw new Error('Enter the 6-digit PIN shown on the TV');
    const data = await linkFetch('/pair', { method: 'POST', body: { pin: clean }, timeoutMs: 8000 });
    if (data?.token) setLinkToken(data.token);
    if (remoteState) remoteState.seq = -1;
    return data;
}

function setRemoteStatus(text, connected) {
    const bar = el('remote-link-bar');
    if (!bar) return;
    bar.hidden = false;
    bar.classList.remove('is-hidden');
    bar.classList.toggle('is-connected', connected === true);
    bar.classList.toggle('is-disconnected', connected !== true);
    const label = bar.querySelector('.remote-link-bar__label');
    if (label && text) label.textContent = text;
}


/** Mirror a TV snapshot onto the phone's (locally inert) remote panel. */
export function applyRemoteSnapshot(raw) {
    const snap = parseStateSnapshot(raw);
    if (!snap) return null;
    if (remoteState) {
        remoteState.seq = snap.seq;
        remoteState.connected = true;
        remoteState.everConnected = true;
    }

    const focused = snap.slots[snap.statusSlotId] || snap.slots.center;
    const intentPlaying = focused?.wantPlaying === true || focused?.playing === true;

    const playBtn = el('remote-play-btn');
    if (playBtn) {
        playBtn.innerHTML = intentPlaying
            ? '<svg viewBox="0 0 12 12" width="12" height="12" focusable="false"><rect x="2.5" y="2" width="1.5" height="8" fill="currentColor"/><rect x="8" y="2" width="1.5" height="8" fill="currentColor"/></svg>'
            : '<svg viewBox="0 0 12 12" width="12" height="12" focusable="false"><path d="M3 2v8l6-4-6-4z" fill="currentColor"/></svg>';
        playBtn.title = intentPlaying ? 'Pause' : 'Play';
        playBtn.setAttribute('aria-label', playBtn.title);
    }

    const muteBtn = el('remote-mute-btn');
    if (muteBtn && focused) {
        const audible = !focused.muted;
        muteBtn.classList.toggle('is-muted', !audible);
        muteBtn.setAttribute('aria-pressed', String(!audible));
        muteBtn.title = audible ? 'Mute' : 'Unmute';
        muteBtn.setAttribute('aria-label', muteBtn.title);
        const pctEl = el('remote-mute-vol-pct');
        if (pctEl) pctEl.textContent = String(Math.round((focused.volume ?? 1) * 100));
    }

    // Channel bar: TV N · name (same wording as syncRemoteChannelBar).
    const bar = el('remote-channel-bar');
    const nameEl = el('remote-channel-name');
    const flagEl = el('remote-channel-flag');
    if (bar && nameEl) {
        const tuning = focused?.preparing === true;
        const name = (focused?.name || '').trim();
        const label = focused?.label || '1';
        bar.classList.toggle('is-hidden', !name && !tuning);
        nameEl.textContent = tuning ? `TV ${label} · Tuning…` : (name ? `TV ${label} · ${name}` : '');
        if (flagEl) flagEl.textContent = name && focused.country ? countryFlagEmoji(focused.country) : '';
    }

    // Screen strip: highlight focused TV, hide disabled satellites, drive
    // the "+" add button and the expanded-grid count from the snapshot.
    let enabledCount = 0;
    queryAllInApp('[data-screen-slot]').forEach((btn) => {
        const slotId = btn.getAttribute('data-screen-slot');
        const slot = snap.slots[slotId];
        if (!slot) return;
        btn.hidden = slotId !== 'center' && !slot.enabled;
        if (slot.enabled) enabledCount += 1;
        btn.classList.toggle('is-active', slotId === snap.statusSlotId);
        const nameSpan = btn.querySelector('.tv-controls__screen-name');
        if (nameSpan) {
            const expanded = btn.closest('.remote-panel__footer-screens')?.classList.contains('is-screens-expanded');
            nameSpan.hidden = !(expanded && slot.name);
            nameSpan.textContent = slot.name || '';
        }
    });
    const stripSection = document.querySelector?.('#remote-shell-screens-footer .remote-panel__footer-screens');
    if (stripSection) stripSection.dataset.screenCount = String(Math.max(1, enabledCount));
    queryAllInApp('.tv-controls__add-screen-btn').forEach((btn) => {
        const atMax = enabledCount >= snap.maxScreens;
        btn.hidden = atMax;
        btn.classList.toggle('is-limit', atMax);
    });

    // Volume dials reflect the TV (master + focused TV gain).
    const setDial = (sliderId, pctId, dialId, value) => {
        const clamped = Math.max(0, Math.min(1, Number(value) || 0));
        const slider = el(sliderId);
        const pctEl = el(pctId);
        const dial = el(dialId);
        if (slider) slider.value = String(Math.round(clamped * 100));
        if (pctEl) pctEl.textContent = String(Math.round(clamped * 100));
        if (dial) dial.style.setProperty('--volume-fill', String(clamped));
    };
    setDial('volume-slider', 'volume-pct', 'volume-dial', snap.masterVolume);
    setDial('tv-volume-slider', 'tv-volume-pct', 'tv-volume-dial', focused?.volume ?? 1);

    // All-keys morph state (play-all / stop-all / mute-all glyphs).
    try {
        const anyPlaying = Object.values(snap.slots).some((s) => s.playing || s.wantPlaying);
        const enabled = Object.values(snap.slots).filter((s) => s.enabled);
        const allPlaying = enabled.length > 0 && enabled.every((s) => s.wantPlaying || s.playing);
        const muteAll = snap.muteAll === true
            || (enabled.length > 0 && enabled.every((s) => s.muted));
        el('remote-mute-all-btn')?.setAttribute('aria-pressed', String(muteAll));
        el('remote-play-all-btn')?.setAttribute('aria-pressed', String(allPlaying));
        el('remote-stop-all-btn')?.setAttribute('aria-pressed', String(anyPlaying));
        const stopBtn = el('remote-stop-all-btn');
        if (stopBtn) stopBtn.classList.toggle('is-hidden', !anyPlaying);
    } catch { /* optional chrome */ }

    applyLibrarySnapshot(snap);
    applySettingsSnapshot(snap.settings);
    applyRadioSnapshot(snap.radio);
    applyGuideCastSnapshot(snap);

    const ver = snap.appVersion ? ` · TV app ${snap.appVersion}` : '';
    setRemoteStatus(focused?.name ? `TV ${focused.label || '1'} · ${focused.name}${ver}` : `Connected${ver}`, true);
    return snap;
}

/**
 * Mirror TV favorites/recents into phone-local state so the existing grids
 * (ChannelGrid/FavoritesFolders) render the TV library unchanged.
 * Dedupes by library signature to avoid re-render churn on every poll.
 */
let lastLibrarySignature = '';
function applyLibrarySnapshot(snap) {
    const signature = JSON.stringify([snap.favorites, snap.recents]);
    if (signature === lastLibrarySignature) return;
    lastLibrarySignature = signature;
    try {
        const favKeys = snap.favorites.map((e) => e.key);
        const favMeta = snap.favorites.map((e) => ({
            key: e.key, name: e.name || '', logo: e.logo || '', countrycode: e.country || '', at: e.at || 0
        }));
        const recMeta = snap.recents.map((e) => ({
            key: e.key, name: e.name || '', logo: e.logo || '', countrycode: e.country || '', at: e.at || 0
        }));
        savePlayerState({
            favorites: favKeys,
            favoritesMeta: favMeta,
            favoritesRootOrder: favKeys,
            favoriteFolders: [],
            recentsMeta: recMeta,
            recents: recMeta.map((e) => e.key)
        });
        import('./ui/channelGrid.js')
            .then(({ ChannelGrid }) => {
                ChannelGrid.refreshFavorites?.();
                ChannelGrid.refreshRecents?.();
            })
            .catch(() => {});
    } catch { /* mirror is best-effort */ }
}

let lastSettingsSignature = '';
/** Reflect TV settings into the phone's settings controls (TV wins). */
function applySettingsSnapshot(settings) {
    if (!settings || typeof settings !== 'object') return;
    const signature = JSON.stringify(settings);
    if (signature === lastSettingsSignature) return;
    lastSettingsSignature = signature;

    const setVal = (id, value) => {
        const node = el(id);
        if (node && value != null && document.activeElement !== node) node.value = String(value);
    };
    setVal('max-tvs-input', settings.maxScreens);
    setVal('buffer-size-select', settings.bufferSize);
    setVal('reattempt-interval-input', settings.reattemptInterval);
    setVal('reattempts-input', settings.reattempts);
    setVal('recents-cap-input', settings.recentsCap);
    setVal('catalog-layout-btn', settings.catalogLayout);
    setVal('header-mode-select', settings.headerMode);
    setVal('chan-switch-mode-select', settings.chanSwitchMode);
    setVal('swap-transition-select', settings.swapTransition);
    setVal('catalog-transition-select', settings.catalogTransition);
    setVal('shutdown-transition-select', settings.shutdownTransition);

    const radioToggle = el('radio-enabled');
    if (radioToggle && typeof settings.radioEnabled === 'boolean' && document.activeElement !== radioToggle) {
        radioToggle.checked = settings.radioEnabled;
    }
}

function toast(text) {
    import('./ui/toast.js')
        .then(({ showAppToast }) => showAppToast(text))
        .catch(() => {});
}

/** Forward one settings control change to the TV (allowlisted keys only). */
function sendSettingsPatch(patch) {
    const keys = Object.keys(patch || {}).join(', ');
    sendRemoteMessage({ v: REMOTE_LINK_VERSION, type: 'settings', patch })
        .then((snap) => {
            toast(snap ? `Sent to TV: ${keys}` : `TV busy — ${keys} queued`);
        })
        .catch(() => {
            toast('TV unreachable — setting not applied');
            setRemoteStatus('TV unreachable — setting not applied', false);
            wakeRemoteLink();
        });
}

/** Render radio transport state onto the reserved snap page + page keys. */
function applyRadioSnapshot(radio) {
    if (!radio) return;
    const page = el('remote-radio-page');
    if (!page) return;
    const title = page.querySelector('.remote-radio-page__station');
    const sub = page.querySelector('.remote-radio-page__sub');
    const toggleBtn = page.querySelector('.remote-radio-page__toggle');
    const favBtn = page.querySelector('.remote-radio-page__fav');
    const name = radio.station?.name || '';
    if (title) title.textContent = name || 'No station';
    if (sub) {
        sub.textContent = radio.loading
            ? 'Connecting…'
            : (radio.error || (radio.playing ? 'Playing' : 'Paused'));
    }
    if (toggleBtn) {
        toggleBtn.textContent = radio.playing ? '⏸' : '▶';
        toggleBtn.setAttribute('aria-pressed', String(radio.playing));
        toggleBtn.title = radio.playing ? 'Pause radio' : 'Play radio';
    }
    if (favBtn) {
        favBtn.classList.toggle('is-active', radio.favorite === true);
        favBtn.setAttribute('aria-pressed', String(radio.favorite === true));
    }
    const vol = page.querySelector('.remote-radio-page__volume');
    if (vol && document.activeElement !== vol) vol.value = String(Math.round((radio.volume ?? 0.85) * 100));
    const muteBtn = page.querySelector('.remote-radio-page__mute');
    if (muteBtn) muteBtn.setAttribute('aria-pressed', String(radio.muted === true));
}

/** Reflect guide visibility + cast session onto phone keys (best-effort). */
function applyGuideCastSnapshot(snap) {
    try {
        const guideBtn = el('remote-guide-toggle');
        if (guideBtn) {
            guideBtn.classList.toggle('is-active', snap.guideOpen === true);
            guideBtn.setAttribute('aria-pressed', String(snap.guideOpen === true));
        }
    } catch { /* optional */ }
    try {
        const castBtn = document.querySelector('[data-remote-action="cast"]');
        if (castBtn && snap.cast) {
            castBtn.classList.toggle('is-active', snap.cast.active === true);
            castBtn.title = snap.cast.active
                ? `Casting${snap.cast.deviceName ? ` to ${snap.cast.deviceName}` : ''}`
                : 'Cast';
        }
    } catch { /* optional */ }
}

/** Send one radio transport message to the TV. */
function sendRadio(action, extra = {}) {
    sendRemoteMessage({ v: REMOTE_LINK_VERSION, type: 'radio', action, ...extra })
        .catch(() => { setRemoteStatus('TV unreachable — radio press discarded', false); wakeRemoteLink(); });
}

function schedulePoll(delayMs) {
    if (!remoteState || remoteState.stopped) return;
    clearTimeout(remoteState.timer);
    remoteState.timer = setTimeout(() => { void pollOnce(); }, Math.max(0, delayMs || 0));
}

async function pollOnce() {
    if (!remoteState || remoteState.stopped) return;
    try {
        const since = typeof remoteState.seq === 'number' ? remoteState.seq : -1;
        const query = since >= 0 ? `?since=${encodeURIComponent(since)}` : '';
        const data = await linkFetch(`/state${query}`, { timeoutMs: LONG_POLL_TIMEOUT_MS + 5000 });
        const snap = parseStateSnapshot(data?.snapshot ?? data);
        if (snap) applyRemoteSnapshot(snap);
        remoteState.retryMs = RETRY_BASE_MS;
        if (snap) setRemoteStatus('Connected', true);
        schedulePoll(0);
    } catch (err) {
        remoteState.connected = false;
        if (err?.code === 'unauthorized') {
            setRemoteStatus('Pairing needed — enter the PIN shown on the TV', false);
        } else if (remoteState.everConnected) {
            setRemoteStatus('TV unreachable — check the TV is on and you share its Wi-Fi', false);
        } else if (linkBaseUrl()) {
            setRemoteStatus('Searching for TV…', false);
        } else {
            setRemoteStatus('TV not found yet — make sure the TV app is open on the same Wi-Fi', false);
        }
        const delay = remoteState.retryMs || RETRY_BASE_MS;
        remoteState.retryMs = Math.min(RETRY_MAX_MS, delay * 2);
        schedulePoll(delay);
    }
}

/** Wake the poll loop (app resume / network change / new endpoint). */
export function wakeRemoteLink() {
    if (!remoteState) return;
    remoteState.retryMs = RETRY_BASE_MS;
    schedulePoll(0);
}

function sendAction(action, slotId = null) {
    const msg = SLOT_SCOPED_ACTIONS.has(action) && slotId
        ? createActionMessage(action, { slotId })
        : createActionMessage(action);
    sendRemoteMessage(msg).catch(() => {
        setRemoteStatus('TV unreachable — press discarded', false);
        wakeRemoteLink();
    });
}

function focusedPhoneSlotId() {
    return el('remote-panel')?.querySelector('[data-screen-slot].is-active')?.getAttribute('data-screen-slot')
        || MultiView.statusSlotId
        || 'center';
}


/**
 * Capture-phase interception: on the phone the local handlers must NOT run
 * (they would act on an empty local mosaic). Instead the press is forwarded.
 * Picker host buttons (numpad/share/travel/layout/bind) keep their local
 * tray behaviour — only actual action options are forwarded.
 */
/** Expanded-strip drag-to-swap: drag a tile onto another (≥12px move). */
let stripDrag = null; // { sourceSlotId, startX, startY, pointerId, moved }
let suppressNextStripClick = false;
function bindStripDrag() {
    if (typeof document === 'undefined') return;
    document.addEventListener('pointerdown', (e) => {
        if (e.button != null && e.button !== 0) return;
        const btn = e.target instanceof Element ? e.target.closest('[data-screen-slot]') : null;
        if (!btn) return;
        const section = btn.closest('.remote-panel__footer-screens');
        if (!section?.classList.contains('is-screens-expanded')) return;
        if (e.target.closest?.('.tv-controls__screen-remove, [data-screen-action]')) return;
        const slotId = btn.getAttribute('data-screen-slot');
        if (!isRemoteSlotId(slotId)) return;
        stripDrag = { sourceSlotId: slotId, startX: e.clientX, startY: e.clientY, pointerId: e.pointerId, moved: false };
    }, true);
    document.addEventListener('pointermove', (e) => {
        if (!stripDrag || e.pointerId !== stripDrag.pointerId) return;
        if (Math.hypot(e.clientX - stripDrag.startX, e.clientY - stripDrag.startY) > 12) {
            stripDrag.moved = true;
        }
    }, true);
    const finish = (e) => {
        if (!stripDrag || e.pointerId !== stripDrag.pointerId) return;
        const { sourceSlotId, moved } = stripDrag;
        stripDrag = null;
        if (!moved) return; // plain tap → focus path handles it
        // The following click must not focus the drop target.
        suppressNextStripClick = true;
        setTimeout(() => { suppressNextStripClick = false; }, 400);
        const under = document.elementFromPoint(e.clientX, e.clientY);
        const targetBtn = under instanceof Element ? under.closest('[data-screen-slot]') : null;
        const toSlotId = targetBtn?.getAttribute('data-screen-slot');
        if (isRemoteSlotId(toSlotId) && toSlotId !== sourceSlotId) {
            sendRemoteMessage(
                { v: REMOTE_LINK_VERSION, type: 'swap', fromSlotId: sourceSlotId, toSlotId },
                { optimistic: () => optimisticTuning('Swapping TVs…') }
            ).catch(() => {});
        }
    };
    document.addEventListener('pointerup', finish, true);
    document.addEventListener('pointercancel', (e) => {
        if (stripDrag && e.pointerId === stripDrag.pointerId) stripDrag = null;
    }, true);
}

function bindRemoteClickInterception() {
    if (remoteClickBound || typeof document === 'undefined') return;
    remoteClickBound = true;
    bindStripDrag();

    document.addEventListener('click', (e) => {
        const target = e.target;
        if (!(target instanceof Element)) return;

        // Phone tab nav (Remote/Browse/Favorites/Recents/Settings).
        const tabBtn = target.closest('[data-phone-tab]');
        if (tabBtn) {
            const tab = tabBtn.getAttribute('data-phone-tab');
            if (tab) {
                e.preventDefault();
                e.stopPropagation();
                activatePhoneTab(tab);
            }
            return;
        }

        // Radio page transport.
        if (target.closest('.remote-radio-page__toggle')) { e.preventDefault(); e.stopPropagation(); sendRadio('toggle'); return; }
        if (target.closest('.remote-radio-page__stop')) { e.preventDefault(); e.stopPropagation(); sendRadio('stop'); return; }
        if (target.closest('.remote-radio-page__mute')) { e.preventDefault(); e.stopPropagation(); sendRadio('toggle-mute'); return; }
        if (target.closest('.remote-radio-page__fav')) { e.preventDefault(); e.stopPropagation(); sendRadio('favorite'); return; }
        if (target.closest('.remote-radio-page__up')) { e.preventDefault(); e.stopPropagation(); sendRadio('station-up'); return; }
        if (target.closest('.remote-radio-page__down')) { e.preventDefault(); e.stopPropagation(); sendRadio('station-down'); return; }

        // Channel tiles: play on the TV (browse/favorites/recents grids).
        // Capture phase beats ChannelGrid's local onPlay wiring.
        const favBtn = target.closest('.channel-tile__fav-btn');
        if (favBtn) {
            const key = favBtn.closest('.channel-tile')?.dataset.channel;
            if (key) {
                e.preventDefault();
                e.stopPropagation();
                sendRemoteMessage({ v: REMOTE_LINK_VERSION, type: 'favorite', channelKey: key }).catch(() => {});
            }
            return;
        }
        const hideBtn = target.closest('.channel-tile__hide-btn, .channel-tile__refresh-btn');
        if (hideBtn) {
            // Local-only tile chrome (hide is TV-personal; refresh is local
            // frame work) — let the tile's own handlers run.
            return;
        }
        const tile = target.closest('.channel-tile[data-channel]');
        if (tile) {
            const key = tile.dataset.channel;
            if (key) {
                e.preventDefault();
                e.stopPropagation();
                const name = tile.querySelector('.channel-tile__name')?.textContent?.trim();
                sendRemoteMessage(
                    { v: REMOTE_LINK_VERSION, type: 'play', channelKey: key, slotId: focusedPhoneSlotId() },
                    { optimistic: () => optimisticTuning(name ? `${name} — Tuning…` : 'Tuning…') }
                ).catch(() => { setRemoteStatus('TV unreachable — play discarded', false); wakeRemoteLink(); });
            }
            return;
        }

        // Radio station tiles (radio catalog): play on the TV's radio.
        const stationTile = target.closest('[data-station-uuid], .station-tile[data-station]');
        if (stationTile) {
            const key = stationTile.dataset.stationUuid || stationTile.dataset.station;
            if (key) {
                e.preventDefault();
                e.stopPropagation();
                sendRadio('play', { stationKey: key });
            }
            return;
        }

        // Multi-TV strip gestures (checked before tile focus, since the
        // remove × lives inside the tile button).
        const removeBtn = target.closest('.tv-controls__screen-remove');
        if (removeBtn) {
            const slotId = removeBtn.closest('[data-screen-slot]')?.getAttribute('data-screen-slot');
            if (isRemoteSlotId(slotId) && slotId !== 'center') {
                e.preventDefault();
                e.stopPropagation();
                sendRemoteMessage({ v: REMOTE_LINK_VERSION, type: 'screen', slotId, enabled: false }).catch(() => {});
            }
            return;
        }

        const addBtn = target.closest('.tv-controls__add-screen-btn');
        if (addBtn) {
            e.preventDefault();
            e.stopPropagation();
            sendRemoteMessage({ v: REMOTE_LINK_VERSION, type: 'screen-add' }).catch(() => {});
            return;
        }

        const expandBtn = target.closest('.tv-controls__screens-expand');
        if (expandBtn) {
            // Local-only toggle (expanded grid is phone chrome, not TV state).
            const section = expandBtn.closest('.remote-panel__footer-screens');
            section?.classList.toggle('is-screens-expanded');
            expandBtn.setAttribute('aria-expanded', String(section?.classList.contains('is-screens-expanded')));
            return;
        }

        const screenBtn = target.closest('[data-screen-slot]');
        if (screenBtn) {
            if (suppressNextStripClick) {
                e.preventDefault();
                e.stopPropagation();
                suppressNextStripClick = false;
                return;
            }
            const slotId = screenBtn.getAttribute('data-screen-slot');
            if (isRemoteSlotId(slotId)) {
                sendRemoteMessage({ v: REMOTE_LINK_VERSION, type: 'focus', slotId }).catch(() => {});
            }
            return;
        }

        const layoutOpt = target.closest('[data-layout-mode]');
        if (layoutOpt) {
            const mode = layoutOpt.getAttribute('data-layout-mode');
            if (mode) {
                sendRemoteMessage({ v: REMOTE_LINK_VERSION, type: 'layout', mode }).catch(() => {});
            }
            return;
        }

        const btn = target.closest('[data-remote-action]');
        if (!btn) return;
        const action = btn.getAttribute('data-remote-action');
        if (!action || action === 'chan-bind-toggle') return; // local tray on phone
        if (action.startsWith('share-copy')) return; // clipboard is meaningless remotely
        e.preventDefault();
        e.stopPropagation();
        sendAction(action, focusedPhoneSlotId());
    }, true);

    // Settings controls: forward allowlisted edits to the TV.
    const SETTINGS_INPUT_MAP = {
        'max-tvs-input': (v) => ({ maxScreens: Number(v) }),
        'buffer-size-select': (v) => ({ bufferSize: Number(v) }),
        'reattempt-interval-input': (v) => ({ reattemptInterval: Number(v) }),
        'reattempts-input': (v) => ({ reattempts: Number(v) }),
        'recents-cap-input': (v) => ({ recentsCap: Number(v) }),
        'header-mode-select': (v) => ({ headerMode: String(v) }),
        'chan-switch-mode-select': (v) => ({ chanSwitchMode: String(v) }),
        'swap-transition-select': (v) => ({ swapTransition: String(v) }),
        'catalog-transition-select': (v) => ({ catalogTransition: String(v) }),
        'shutdown-transition-select': (v) => ({ shutdownTransition: String(v) }),
        'radio-enabled': (v, node) => ({ radioEnabled: node.checked === true })
    };
    const forwardSettings = (node) => {
        if (!(node instanceof Element) || !node.id) return;
        const mapFn = SETTINGS_INPUT_MAP[node.id];
        if (!mapFn) return;
        lastSettingsSignature = ''; // let the TV echo repaint authoritatively
        sendSettingsPatch(mapFn(node.value, node));
    };
    document.addEventListener('change', (e) => forwardSettings(e.target), true);
    // Android 10 WebView: many controls emit `input` but never `change`
    // (sliders, number fields). Debounce input and forward the same way.
    let settingsInputTimer = null;
    let pendingSettingsNode = null;
    document.addEventListener('input', (e) => {
        const node = e.target;
        if (!(node instanceof Element) || !node.id || !SETTINGS_INPUT_MAP[node.id]) return;
        pendingSettingsNode = node;
        clearTimeout(settingsInputTimer);
        settingsInputTimer = setTimeout(() => {
            if (pendingSettingsNode) forwardSettings(pendingSettingsNode);
            pendingSettingsNode = null;
        }, 300);
    }, true);

    // Volume sliders: forward master / TV gain (debounced); radio-page volume.
    let volTimer = null;
    document.addEventListener('input', (e) => {
        const slider = e.target;
        if (!(slider instanceof Element)) return;
        if (slider.classList.contains('remote-radio-page__volume')) {
            const value = Number(slider.value) / 100;
            if (Number.isFinite(value)) sendRadio('volume', { value });
            return;
        }
        const master = slider.id === 'volume-slider';
        if (!master && slider.id !== 'tv-volume-slider') return;
        const value = Number(slider.value) / 100;
        if (!Number.isFinite(value)) return;
        const msg = master
            ? { v: REMOTE_LINK_VERSION, type: 'volume', value, master: true }
            : { v: REMOTE_LINK_VERSION, type: 'volume', value, slotId: focusedPhoneSlotId() };
        clearTimeout(volTimer);
        volTimer = setTimeout(() => { sendRemoteMessage(msg).catch(() => {}); }, 120);
    }, true);
}

function ensureLinkBar() {
    if (typeof document === 'undefined') return;
    const bar = el('remote-link-bar');
    if (!bar) return;
    // Move the static bar to the top of the staging column (above the
    // catalog body) so the connection state persists across phone tabs.
    const catalogBody = el('tv-catalog-body');
    const host = catalogBody?.parentElement || el('remote-shell');
    if (host && bar.parentElement !== host) host.prepend(bar);
    if (bar.dataset.linkBarWired === '1') return;
    bar.dataset.linkBarWired = '1';
    bar.querySelector('.remote-link-bar__pair')?.addEventListener('click', () => {
        const pin = window.prompt?.('Enter the 6-digit PIN shown on the TV:');
        if (!pin) return;
        pairWithPin(pin)
            .then(() => { setRemoteStatus('Paired', true); wakeRemoteLink(); })
            .catch((err) => setRemoteStatus(err?.message || 'Pairing failed', false));
    });
}

/**
 * Remote-role init (phone): forward clicks, long-poll TV state with
 * backoff, show the connection bar. Safe to call repeatedly.
 */
/** Native shell (NSD discovery) pushes the TV endpoint here. */
export function setRemoteEndpoint(host, port) {
    setLinkEndpoint(host, port);
    window.MagicTvRemoteLink = window.MagicTvRemoteLink || {};
    window.MagicTvRemoteLink.setEndpoint = (h, p) => {
        setLinkEndpoint(h, p);
        wakeRemoteLink();
    };
    window.MagicTvRemoteLink.wake = () => wakeRemoteLink();
    wakeRemoteLink();
}

const PHONE_TABS = ['remote', 'browse', 'favorites', 'recents', 'settings'];

/**
 * Activate a phone tab: remote pager vs browser panel. Reuses the app's own
 * tab system (`switchTab` via the registered deps) so panels, catalog
 * chrome and scroll handling stay the app's. Falls back to manual panel
 * toggling if the app hasn't wired deps yet (early boot).
 */
export function activatePhoneTab(tab) {
    if (!PHONE_TABS.includes(tab)) return;
    document.querySelectorAll('[data-phone-tab]').forEach((btn) => {
        const on = btn.getAttribute('data-phone-tab') === tab;
        btn.classList.toggle('is-active', on);
        btn.setAttribute('aria-pressed', String(on));
    });
    const body = document.body;
    body?.classList.toggle('phone-tab-remote', tab === 'remote');
    body?.classList.toggle('phone-tab-browser', tab !== 'remote');
    // App tab switch (deps.switchTab registered in app.js init).
    try {
        const fn = window.__magicTvSwitchTab;
        if (typeof fn === 'function') { fn(tab); return; }
    } catch { /* fall through */ }
    // Fallback: toggle panels directly (joined layout semantics).
    const root = el('tv-catalog-body');
    root?.classList.toggle('is-remote-view', tab === 'remote');
    const panel = el(`${tab}-panel`);
    document.querySelectorAll('.tv-panel').forEach((p) => p.classList.toggle('is-active', p === panel));
}

/** Phone import wiring: existing Settings file input, remote-role only. */
function bindPhoneImport() {
    const input = el('import-user-data-input');
    const btn = el('import-user-data-btn');
    if (!input || !btn || input.dataset.phoneImportBound === '1') return;
    input.dataset.phoneImportBound = '1';
    // The web handler (userDataSettings) also binds `change` on this input
    // for local-only import; our capture-phase listener runs first and
    // takes over in remote role (local apply + push-to-TV merge).
    input.addEventListener('change', async () => {
        const file = input.files?.[0];
        input.value = '';
        if (!file) return;
        try {
            const text = await file.text();
            const summary = await importUserDataFromText(text, { mode: 'merge' });
            toast(`Imported: ${summary.favorites} favorites, ${summary.recents} recents — merged on phone + TV`);
        } catch (err) {
            toast(err?.message || 'Import failed');
        }
    }, true);
    btn.addEventListener('click', (e) => {
        // Ensure the file picker opens even if the web binder ran first.
        e.preventDefault();
        input.click();
    }, true);
}

/** Wire the phone tab bar (static markup in #remote-tab-bar). */
function ensurePhoneTabBar() {
    const bar = el('remote-tab-bar');
    if (!bar) return;
    // Sit directly under the link bar at staging level (persists across tabs).
    const linkBar = el('remote-link-bar');
    const host = linkBar?.parentElement || el('tv-catalog-body')?.parentElement;
    if (host && bar.parentElement !== host) {
        if (linkBar && linkBar.nextSibling) host.insertBefore(bar, linkBar.nextSibling);
        else host.prepend(bar);
    }
    if (bar.dataset.wired !== '1') {
        bar.dataset.wired = '1';
        bar.querySelectorAll('[data-phone-tab]').forEach((btn) => {
            btn.addEventListener('click', () => {
                const tab = btn.getAttribute('data-phone-tab');
                if (tab) activatePhoneTab(tab);
            });
        });
    }
    // Reflect current app tab if the app already switched.
    activatePhoneTab('remote');
}

/** Unhide the multi-TV strip footer (pinned chrome in remote role). */
function ensureScreensFooter() {
    const footer = el('remote-shell-screens-footer');
    if (!footer) return;
    footer.classList.remove('is-hidden');
    footer.removeAttribute('hidden');
    footer.setAttribute('aria-hidden', 'false');
}

export function initRemoteLink() {
    if (remoteState) return remoteState;
    remoteState = { seq: -1, retryMs: RETRY_BASE_MS, stopped: false, timer: null, connected: false };
    ensureLinkBar();
    ensurePhoneTabBar();
    bindPhoneImport();
    ensureScreensFooter();
    bindRemoteClickInterception();
    setRemoteStatus(linkBaseUrl() ? 'Searching for TV…' : 'TV not found yet — open the TV app on the same Wi-Fi', false);
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') wakeRemoteLink();
        });
    }
    schedulePoll(0);
    return remoteState;
}

export function stopRemoteLink() {
    if (!remoteState) return;
    remoteState.stopped = true;
    clearTimeout(remoteState.timer);
}
