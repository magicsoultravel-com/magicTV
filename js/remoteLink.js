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
import { channelKey } from './tvProviders/channelShape.js';
import { FavoritesRecents } from './storage/favoritesRecents.js';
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

/** Build the wire snapshot the phone renders (and long-polls for). */
export function collectStateSnapshot() {
    const slots = {};
    for (const slotId of Object.keys(MultiView.slots || {})) {
        if (isRemoteSlotId(slotId)) slots[slotId] = collectSlotSnapshot(slotId);
    }
    return {
        v: REMOTE_LINK_VERSION,
        type: 'state',
        seq: displaySeq,
        appVersion: typeof displayDeps?.appVersion === 'string' ? displayDeps.appVersion : '',
        statusSlotId: MultiView.statusSlotId || 'center',
        masterVolume: MultiView.sharedVolume ?? 0.85,
        muteAll: MultiView.isMuteAllActive?.() ?? false,
        maxScreens: MultiView.getMaxMosaicSlots?.() ?? 6,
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
    }

    return notifyStateChanged();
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
            handleRemoteMessage: (raw) => handleRemoteMessage(raw).then((result) => {
                try {
                    nativeBridge()?.onActionResult?.(
                        result.ok === true,
                        JSON.stringify(result.snapshot)
                    );
                } catch { /* shell gone — HTTP side times out gracefully */ }
                return result;
            }),
            getStateSnapshot: () => JSON.stringify(collectStateSnapshot()),
            getSeq: () => displaySeq,
            version: REMOTE_LINK_VERSION
        };
        window.addEventListener('tv:state_changed', () => { notifyStateChanged(); });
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
        if (!res.ok) throw new Error(`TV link HTTP ${res.status}`);
        return await res.json().catch(() => ({}));
    } finally {
        if (timer) clearTimeout(timer);
    }
}

/** Send one validated message to the TV; resolves with the fresh snapshot. */
export async function sendRemoteMessage(msg) {
    const data = await linkFetch('/action', { method: 'POST', body: msg, timeoutMs: 8000 });
    const snap = parseStateSnapshot(data?.snapshot ?? data);
    if (snap) applyRemoteSnapshot(snap);
    return snap;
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

    const ver = snap.appVersion ? ` · TV app ${snap.appVersion}` : '';
    setRemoteStatus(focused?.name ? `TV ${focused.label || '1'} · ${focused.name}${ver}` : `Connected${ver}`, true);
    return snap;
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
function bindRemoteClickInterception() {
    if (remoteClickBound || typeof document === 'undefined') return;
    remoteClickBound = true;

    document.addEventListener('click', (e) => {
        const target = e.target;
        if (!(target instanceof Element)) return;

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

    // Volume sliders: forward master / TV gain (debounced).
    let volTimer = null;
    document.addEventListener('input', (e) => {
        const slider = e.target;
        if (!(slider instanceof Element)) return;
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
    // Move the static bar to the top of the remote shell (role CSS shows it
    // only there); its Pair button is wired once via a delegated listener.
    const host = el('remote-shell');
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
