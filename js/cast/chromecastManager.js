/**
 * Single owner of the page-wide Chromecast session for magicTV.
 *
 * `CastContext` is a singleton: one session, one receiver, per tab. TV tiles
 * and radio both cast through here — the manager tracks a single owner
 * ({ kind: 'tv', slotId } | { kind: 'radio' } | null) so the two surfaces
 * can never both believe they are casting. Starting one while the other owns
 * the session is an explicit, announced takeover (handled by callers via
 * `takeoverMessageFor` before they mutate anything).
 *
 * Events: `cast:state_changed` (owner/session/volume/playing snapshot) and
 * `cast:host_toggled`. Run `node` tests in test/castControls.test.mjs.
 */
import { showAppToast } from '../ui/toast.js';

const CAST_STATE_KEY = 'magicTV:castState';
const HOST_AUDIO_KEY = 'magicTV:castHostAudio';
const HOST_VIDEO_KEY = 'magicTV:castHostVideo';
const DEFAULT_RECEIVER_APP_ID = 'CC1AD845';
const CAST_SENDER_URL = 'https://www.gstatic.com/cv/js/sender/v1/cast_sender.js?loadCastFramework=1';

/** @type {import('../multiView.js').MultiView | null} */
let multiViewRef = null;

let sdkInitPromise = null;
let remotePlayerBound = false;
let contextListenersBound = false;
/** @type {cast.framework.CastContext | null} */
let castContext = null;
/** @type {cast.framework.RemotePlayer | null} */
let remotePlayer = null;
/** @type {cast.framework.RemotePlayerController | null} */
let remotePlayerController = null;

/** @type {{ kind: 'tv', slotId: string } | { kind: 'radio' } | null} */
let castOwner = null;
let castActiveSlotId = null; // mirror of castOwner.slotId when kind === 'tv'
let castDeviceName = null;
let ownerGeneration = 0;
let internalSessionEnd = false;
let hostAudioEnabled = false;
let hostVideoEnabled = false;
let castPlaying = true;
let castMuted = false;
let castVolume = 1;
let currentChannel = null;

/** Snapshot of local player state before casting started. */
let localSnapshot = /** @type {{ wasPlaying: boolean, wasMuted: boolean } | null} */ (null);

function readBool(key, fallback = false) {
    try {
        const v = localStorage.getItem(key);
        if (v === 'true') return true;
        if (v === 'false') return false;
    } catch { /* ignore */ }
    return fallback;
}

function writeBool(key, value) {
    try { localStorage.setItem(key, String(Boolean(value))); } catch { /* ignore */ }
}

function loadCastPersistedState() {
    hostAudioEnabled = readBool(HOST_AUDIO_KEY, false);
    hostVideoEnabled = readBool(HOST_VIDEO_KEY, false);
    try {
        const raw = localStorage.getItem(CAST_STATE_KEY);
        if (!raw) return null;
        return JSON.parse(raw);
    } catch {
        return null;
    }
}

function saveCastPersistedState() {
    try {
        localStorage.setItem(CAST_STATE_KEY, JSON.stringify({
            castActiveSlotId,
            castChannelUrl: currentChannel?.url_resolved || currentChannel?.url || '',
            castChannelName: currentChannel?.name || ''
        }));
    } catch { /* ignore */ }
}

function clearCastPersistedState() {
    try { localStorage.removeItem(CAST_STATE_KEY); } catch { /* ignore */ }
}

/**
 * Toast text for an explicit takeover, or null when no takeover is needed.
 * Pure so tests can pin the copy and the trigger condition.
 * @param {{ kind: string, slotId?: string } | null} owner
 * @param {'tv'|'radio'} nextKind
 * @returns {string | null}
 */
export function takeoverMessageFor(owner, nextKind) {
    if (!owner) return null;
    if (owner.kind === nextKind) return null;
    return owner.kind === 'tv'
        ? 'Stopped TV cast — started radio'
        : 'Stopped radio cast — started TV';
}

/** Snapshot for the unified cast event. */
export function buildCastStateSnapshot() {
    return {
        owner: castOwner ? { ...castOwner } : null,
        isCasting: ChromecastManager.isCasting(),
        isTvCasting: ChromecastManager.isTvCasting(),
        isRadioCasting: ChromecastManager.isRadioCasting(),
        castActiveSlotId,
        deviceName: castDeviceName,
        hostAudioEnabled,
        hostVideoEnabled,
        volume: castVolume,
        muted: castMuted,
        playing: castPlaying
    };
}

function emitCastStateChanged() {
    window.dispatchEvent(new CustomEvent('cast:state_changed', {
        detail: buildCastStateSnapshot()
    }));
}

function emitHostToggled() {
    window.dispatchEvent(new CustomEvent('cast:host_toggled', {
        detail: { hostAudioEnabled, hostVideoEnabled }
    }));
}

/** Volume/mute rides the unified state event (snapshot carries the levels). */
function emitCastVolumeChanged() {
    emitCastStateChanged();
}

/** Receiver is playing only for PLAYING/BUFFERING/LOADING — IDLE/no media is not playing. */
export function deriveCastPlaying(remote, media) {
    const raw = remote?.playerState || media?.playerState || '';
    const state = String(raw).toUpperCase();
    if (!state || state === 'IDLE' || state === 'STOPPED') return false;
    return state === 'PLAYING' || state === 'BUFFERING' || state === 'LOADING';
}

const CONTENT_TYPE_APPLE = 'application/vnd.apple.mpegurl';
const CONTENT_TYPE_XMPEG = 'application/x-mpegURL';
const LOAD_VERIFY_MS = 3500;
const LOAD_VERIFY_POLL_MS = 200;

/** Prefer apple MPEG-URL for .m3u8 (and common HLS query forms). */
export function sniffCastContentType(url) {
    const u = String(url || '').trim().toLowerCase();
    if (!u) return CONTENT_TYPE_XMPEG;
    if (u.includes('.m3u8') || u.includes('m3u8') || u.includes('format=m3u')) {
        return CONTENT_TYPE_APPLE;
    }
    return CONTENT_TYPE_XMPEG;
}

/**
 * Ordered load attempts for Default Media Receiver live HLS.
 * @returns {Array<{ contentType: string, segment: 'TS'|'FMP4'|null }>}
 */
export function buildCastLoadAttempts(url) {
    const primary = sniffCastContentType(url);
    const secondary = primary === CONTENT_TYPE_APPLE ? CONTENT_TYPE_XMPEG : CONTENT_TYPE_APPLE;
    return [
        { contentType: primary, segment: 'TS' },
        { contentType: primary, segment: 'FMP4' },
        { contentType: primary, segment: null },
        { contentType: secondary, segment: 'TS' }
    ];
}

/** Short toast-friendly message from Cast / load errors. */
export function formatCastError(err) {
    const raw = String(err?.message || err || '').trim();
    const lower = raw.toLowerCase();
    if (!raw) return 'Cast failed';
    if (lower.includes('cancel')) return raw;
    if (lower.includes('unreachable') || lower.includes('cors') || lower.includes('network')) {
        return 'Stream unreachable by Cast device';
    }
    if (lower.includes('idle') || lower.includes('load failed') || lower.includes('did not start')) {
        return 'Cast load failed — stream may be blocked for Chromecast';
    }
    if (lower.includes('no stream') || lower.includes('no cast session')) return raw;
    if (raw.length > 72) return `${raw.slice(0, 69)}…`;
    return raw;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveHlsSegmentFormat(segment) {
    const map = chrome.cast?.media?.HlsSegmentFormat;
    if (!map || !segment) return null;
    if (segment === 'TS' && map.TS != null) return map.TS;
    if (segment === 'FMP4' && map.FMP4 != null) return map.FMP4;
    return null;
}

function resolveHlsVideoSegmentFormat(segment) {
    const map = chrome.cast?.media?.HlsVideoSegmentFormat;
    if (!map || !segment) return null;
    if (segment === 'TS' && map.MPEG2_TS != null) return map.MPEG2_TS;
    if (segment === 'FMP4' && map.FMP4 != null) return map.FMP4;
    return null;
}

function getPlayerStateString() {
    const media = getMedia();
    const raw = remotePlayer?.playerState || media?.playerState || '';
    return String(raw).toUpperCase();
}

function getIdleReasonString(media = getMedia()) {
    const reason = media?.idleReason
        ?? remotePlayer?.playerStateExact
        ?? '';
    return String(reason || '').toUpperCase();
}

function isAbsoluteHttpUrl(url) {
    return /^https?:\/\//i.test(String(url || '').trim());
}

function getSession() {
    return castContext?.getCurrentSession?.() || null;
}

function readDeviceName() {
    try {
        return getSession()?.getCastDevice?.()?.friendlyName || null;
    } catch { return null; }
}

/** Hand ownership to `next`; bumps the generation so stale async work aborts. */
function claimOwnership(next) {
    castOwner = next;
    castActiveSlotId = next?.kind === 'tv' ? next.slotId : null;
    ownerGeneration += 1;
    castDeviceName = null;
}

function clearOwnership() {
    castOwner = null;
    castActiveSlotId = null;
    castDeviceName = null;
    ownerGeneration += 1;
}

function loadCastSdk() {
    if (sdkInitPromise) return sdkInitPromise;
    sdkInitPromise = new Promise((resolve, reject) => {
        if (window.cast?.framework) {
            resolve();
            return;
        }
        window.__onGCastApiAvailable = (isAvailable) => {
            if (isAvailable) resolve();
            else reject(new Error('Cast API unavailable'));
        };
        const existing = document.querySelector('script[data-cast-sender]');
        if (existing) {
            existing.addEventListener('load', () => {
                if (window.cast?.framework) resolve();
            }, { once: true });
            return;
        }
        const script = document.createElement('script');
        script.src = CAST_SENDER_URL;
        script.dataset.castSender = '1';
        script.async = true;
        script.onerror = () => reject(new Error('Failed to load Cast SDK'));
        document.head.appendChild(script);
    });
    return sdkInitPromise;
}

function setupRemotePlayer() {
    if (!window.cast?.framework || remotePlayerBound) return;
    remotePlayer = new cast.framework.RemotePlayer();
    remotePlayerController = new cast.framework.RemotePlayerController(remotePlayer);
    remotePlayerBound = true;

    const syncFromRemote = () => {
        const nextPlaying = deriveCastPlaying(remotePlayer, getMedia());
        const playingChanged = nextPlaying !== castPlaying;
        castPlaying = nextPlaying;
        castMuted = remotePlayer?.isMuted === true;
        castVolume = typeof remotePlayer?.volumeLevel === 'number' ? remotePlayer.volumeLevel : castVolume;
        emitCastVolumeChanged();
        if (playingChanged) emitCastStateChanged();
    };

    remotePlayerController.addEventListener(
        cast.framework.RemotePlayerEventType.IS_PAUSED_CHANGED,
        syncFromRemote
    );
    remotePlayerController.addEventListener(
        cast.framework.RemotePlayerEventType.VOLUME_LEVEL_CHANGED,
        syncFromRemote
    );
    remotePlayerController.addEventListener(
        cast.framework.RemotePlayerEventType.IS_MUTED_CHANGED,
        syncFromRemote
    );
    remotePlayerController.addEventListener(
        cast.framework.RemotePlayerEventType.PLAYER_STATE_CHANGED,
        syncFromRemote
    );
}

function bindCastContextListeners() {
    if (!castContext || contextListenersBound) return;
    contextListenersBound = true;
    castContext.addEventListener(
        cast.framework.CastContextEventType.SESSION_STATE_CHANGED,
        (event) => {
            const state = event.sessionState;
            if (state === cast.framework.SessionState.SESSION_ENDED
                || state === cast.framework.SessionState.SESSION_START_FAILED) {
                if (internalSessionEnd) return; // our own takeover/stop already handled it
                ChromecastManager._onSessionEnded();
            } else if (state === cast.framework.SessionState.SESSION_STARTED) {
                castDeviceName = readDeviceName();
                emitCastStateChanged();
            }
        }
    );
}

/**
 * @param {object} channel
 * @param {{ contentType?: string, segment?: 'TS'|'FMP4'|null }} [opts]
 */
export function buildMediaInfoOptions(channel, opts = {}) {
    const url = (channel?.url_resolved || channel?.url || '').trim();
    const contentType = opts.contentType || sniffCastContentType(url);
    return {
        url,
        contentType,
        segment: opts.segment === undefined ? null : opts.segment,
        title: channel?.name || 'magicTV',
        logo: isAbsoluteHttpUrl(channel?.logo) ? String(channel.logo).trim() : ''
    };
}

/** Radio stream content types (ported from the old radioCast adapter). */
export function radioCastContentType(url) {
    const path = String(url || '').split('?')[0].toLowerCase();
    if (path.endsWith('.aac')) return 'audio/aac';
    if (path.endsWith('.ogg') || path.endsWith('.oga')) return 'audio/ogg';
    if (path.endsWith('.m3u8')) return CONTENT_TYPE_XMPEG;
    return 'audio/mpeg';
}

/**
 * Plain-object media description for buildMediaInfo / pure tests.
 * @param {string} url
 * @param {string} [name]
 */
export function buildRadioMediaInfoOptions(url, name = '') {
    const trimmed = String(url || '').trim();
    return {
        url: trimmed,
        contentType: radioCastContentType(trimmed),
        segment: null,
        title: name || 'Radio',
        logo: ''
    };
}

function buildMediaInfo(channel, opts = {}) {
    const isRadioInfo = channel && typeof channel === 'object'
        && 'contentType' in channel && 'url' in channel && !('url_resolved' in channel);
    const info = isRadioInfo
        ? buildRadioMediaInfoOptions(channel.url, channel.title || channel.name)
        : buildMediaInfoOptions(channel, opts);
    const mediaInfo = new chrome.cast.media.MediaInfo(info.url, info.contentType);
    mediaInfo.streamType = chrome.cast.media.StreamType.LIVE;
    mediaInfo.hlsSegmentFormat = undefined;
    mediaInfo.hlsVideoSegmentFormat = undefined;

    const seg = resolveHlsSegmentFormat(info.segment);
    if (seg != null) mediaInfo.hlsSegmentFormat = seg;
    const vseg = resolveHlsVideoSegmentFormat(info.segment);
    if (vseg != null) mediaInfo.hlsVideoSegmentFormat = vseg;

    const metadata = new chrome.cast.media.GenericMediaMetadata();
    metadata.title = info.title;
    if (info.logo && chrome.cast?.Image) {
        try {
            metadata.images = [new chrome.cast.Image(info.logo)];
        } catch { /* ignore */ }
    }
    mediaInfo.metadata = metadata;
    return mediaInfo;
}

function getMedia() {
    return getSession()?.getMediaSession?.() || null;
}

function syncLocalCastFlagsFromRemote() {
    const media = getMedia();
    castPlaying = deriveCastPlaying(remotePlayer, media);
    if (remotePlayer) {
        castMuted = remotePlayer.isMuted === true;
        if (typeof remotePlayer.volumeLevel === 'number') {
            castVolume = remotePlayer.volumeLevel;
        }
    }
}

/**
 * Wait until PLAYING/BUFFERING/LOADING, or fail on IDLE+error / timeout still IDLE.
 * PAUSED after load counts as success (autoplay may be blocked but media loaded).
 */
async function verifyMediaStarted(timeoutMs = LOAD_VERIFY_MS) {
    const deadline = Date.now() + timeoutMs;
    let sawNonIdle = false;

    while (Date.now() < deadline) {
        const state = getPlayerStateString();
        if (state === 'PLAYING' || state === 'BUFFERING' || state === 'LOADING') {
            syncLocalCastFlagsFromRemote();
            return;
        }
        if (state === 'PAUSED') {
            syncLocalCastFlagsFromRemote();
            castPlaying = false;
            return;
        }
        if (state && state !== 'IDLE' && state !== 'STOPPED') {
            sawNonIdle = true;
        }
        if (state === 'IDLE' || state === 'STOPPED' || !state) {
            const idleReason = getIdleReasonString();
            if (idleReason === 'ERROR' || idleReason === 'INTERRUPTED') {
                throw new Error('Cast load failed — stream may be blocked for Chromecast');
            }
            // After we briefly left IDLE, returning to IDLE is a hard fail.
            if (sawNonIdle && state === 'IDLE') {
                throw new Error('Cast load failed — stream may be blocked for Chromecast');
            }
        }
        await sleep(LOAD_VERIFY_POLL_MS);
    }

    const finalState = getPlayerStateString();
    if (finalState === 'PLAYING' || finalState === 'BUFFERING' || finalState === 'LOADING' || finalState === 'PAUSED') {
        syncLocalCastFlagsFromRemote();
        if (finalState === 'PAUSED') castPlaying = false;
        return;
    }
    throw new Error('Cast load did not start — stream unreachable by Cast device');
}

async function loadMediaAttempt(session, channel, attempt) {
    const request = new chrome.cast.media.LoadRequest(
        buildMediaInfo(channel, { contentType: attempt.contentType, segment: attempt.segment })
    );
    request.autoplay = true;
    try {
        await session.loadMedia(request);
    } catch (err) {
        const msg = String(err?.description || err?.message || err || 'loadMedia failed');
        throw new Error(msg);
    }
    await verifyMediaStarted();
}

async function loadMediaOnSession(session, channel) {
    const url = (channel?.url_resolved || channel?.url || '').trim();
    if (!url) throw new Error('No stream URL');
    if (!isAbsoluteHttpUrl(url)) {
        throw new Error('Stream unreachable by Cast device');
    }

    const attempts = buildCastLoadAttempts(url);
    let lastError = null;

    for (let i = 0; i < attempts.length; i++) {
        try {
            await loadMediaAttempt(session, channel, attempts[i]);
            syncLocalCastFlagsFromRemote();
            return;
        } catch (err) {
            lastError = err;
            // Brief pause before next format attempt
            await sleep(120);
        }
    }

    throw lastError || new Error('Cast load failed');
}

async function abortFailedCast(slotId) {
    internalSessionEnd = true;
    try {
        castContext?.endCurrentSession?.(true);
    } catch { /* ignore */ } finally {
        internalSessionEnd = false;
    }
    ChromecastManager._onSessionEnded(slotId);
}

function getLocalPlayer(slotId) {
    return multiViewRef?.slots?.[slotId]?.player || null;
}

function snapshotLocalPlayer(slotId) {
    const player = getLocalPlayer(slotId);
    if (!player) {
        localSnapshot = { wasPlaying: false, wasMuted: true };
        return;
    }
    localSnapshot = {
        wasPlaying: player.wantPlaying === true || player.playing === true,
        wasMuted: player.muted !== false
    };
}

/**
 * Host toggles → what the local <video> has to do.
 * A paused element emits no sound, so "audio on host" implies play; mute then
 * follows the audio flag alone.
 * @param {{ hostVideo?: boolean, hostAudio?: boolean }} [state]
 * @returns {{ shouldPlay: boolean, shouldMute: boolean }}
 */
export function resolveHostPlayback({ hostVideo = false, hostAudio = false } = {}) {
    return {
        shouldPlay: Boolean(hostVideo || hostAudio),
        shouldMute: !hostAudio
    };
}

function applyHostPlaybackState(slotId) {
    const player = getLocalPlayer(slotId);
    if (!player?.channel) return;
    if (!ChromecastManager.isCasting() || castActiveSlotId !== slotId) return;

    const { shouldPlay, shouldMute } = resolveHostPlayback({
        hostVideo: hostVideoEnabled,
        hostAudio: hostAudioEnabled
    });

    if (shouldPlay) {
        if (player.wantPlaying !== true && !player.playing) {
            player.resume?.();
        }
    } else if (player.playing || player.wantPlaying) {
        player.pause?.();
    }

    if (shouldMute) {
        if (!player.muted) player.mute?.();
    } else if (player.muted) {
        player.unmute?.();
    }
    player.applyAudioToVideo?.();
}

function restoreLocalPlayer(slotId) {
    const player = getLocalPlayer(slotId);
    if (!player) {
        localSnapshot = null;
        return;
    }

    const stuckLoading = player.loading === true
        || (player.wantPlaying === true && player.playing !== true);
    // Either host flag means the tile was playing throughout the cast — leave it going.
    const keepPlaying = hostVideoEnabled || hostAudioEnabled;
    if (stuckLoading || (!keepPlaying && (player.playing || player.wantPlaying))) {
        player.pause?.();
    }

    if (localSnapshot) {
        // Host audio is an explicit "I want sound" — don't re-mute from the snapshot.
        if (localSnapshot.wasMuted && !hostAudioEnabled) player.mute?.();
        else player.unmute?.();
    }
    player.applyAudioToVideo?.();
    localSnapshot = null;
}

export const ChromecastManager = {
    init(multiView) {
        multiViewRef = multiView;
        loadCastPersistedState();
        return this.ensureSdk().then(() => this.tryRestoreSession()).catch(() => {});
    },

    /**
     * Entry point for the radio adapter (which has no MultiView): ensure the
     * SDK/context exist without restoring a TV slot.
     */
    async ensureReady() {
        await this.ensureSdk();
    },

    /**
     * End the current session (whatever it is) through the one path that
     * restores local players consistently. Used by takeovers and stops.
     */
    async endSession() {
        internalSessionEnd = true;
        try {
            await castContext?.endCurrentSession?.(true);
        } catch { /* ignore */ } finally {
            internalSessionEnd = false;
        }
        this._onSessionEnded();
    },

    async ensureSdk() {
        await loadCastSdk();
        if (!window.cast?.framework) throw new Error('Cast framework missing');
        castContext = cast.framework.CastContext.getInstance();
        // setOptions may only run once per CastContext, and the singleton is
        // shared with any other code that grabbed it — never re-run it.
        if (!castContext._magicTvOptionsSet) {
            castContext.setOptions({
                receiverApplicationId: chrome.cast?.media?.DEFAULT_MEDIA_RECEIVER_APP_ID || DEFAULT_RECEIVER_APP_ID,
                autoJoinPolicy: chrome.cast.AutoJoinPolicy.ORIGIN_SCOPED,
                androidReceiverCompatible: true
            });
            castContext._magicTvOptionsSet = true;
        }
        setupRemotePlayer();
        bindCastContextListeners();
    },

    async tryRestoreSession() {
        const persisted = loadCastPersistedState();
        const session = getSession();
        if (!session) {
            if (persisted?.castActiveSlotId) clearCastPersistedState();
            clearOwnership();
            currentChannel = null;
            emitCastStateChanged();
            return;
        }

        if (persisted?.castActiveSlotId) {
            claimOwnership({ kind: 'tv', slotId: persisted.castActiveSlotId });
            if (persisted.castChannelUrl) {
                currentChannel = {
                    url_resolved: persisted.castChannelUrl,
                    name: persisted.castChannelName || 'magicTV'
                };
            }
            emitCastStateChanged();
        }
    },

    /** Current cast owner, or null when nothing is casting. */
    getOwner() {
        return castOwner && getSession() ? { ...castOwner } : null;
    },

    /** True when *some* cast session is active (either kind). */
    isCasting() {
        return Boolean(getSession() && castOwner);
    },

    /** True only when a TV tile owns the session. */
    isTvCasting() {
        return Boolean(getSession() && castOwner?.kind === 'tv');
    },

    /** True only when radio owns the session. */
    isRadioCasting() {
        return Boolean(getSession() && castOwner?.kind === 'radio');
    },

    getActiveSlot() {
        return this.isTvCasting() ? castActiveSlotId : null;
    },

    getDeviceName() {
        return castDeviceName;
    },

    getHostAudio() {
        return hostAudioEnabled;
    },

    getHostVideo() {
        return hostVideoEnabled;
    },

    /** Active cast tile that keeps the sound on the host but hides the picture. */
    isHostAudioOnlySlot(slotId) {
        return Boolean(
            slotId
            && castActiveSlotId === slotId
            && this.isTvCasting()
            && hostAudioEnabled
            && !hostVideoEnabled
        );
    },

    isCastPlaying() {
        return castPlaying;
    },

    isCastMuted() {
        return castMuted;
    },

    getCastVolume() {
        return castVolume;
    },

    getCurrentChannel() {
        return currentChannel;
    },

    /**
     * Start (or retune) a radio cast. Explicit takeover from a TV cast is
     * announced; a retune while radio already owns the session just reloads.
     * Throws on cancel/failure (message already toast-friendly).
     */
    async startRadioCast(url, name = '') {
        await this.ensureSdk();
        const stationUrl = String(url || '').trim();
        if (!stationUrl) throw new Error('No station URL to cast.');
        if (!isAbsoluteHttpUrl(stationUrl)) {
            throw new Error('Stream unreachable by Cast device');
        }

        const alreadyRadio = castOwner?.kind === 'radio' && Boolean(getSession());
        if (!alreadyRadio && castOwner && getSession()) {
            const takeover = takeoverMessageFor(castOwner, 'radio');
            await this.endSession();
            if (takeover) showAppToast(takeover);
        }

        if (!alreadyRadio) claimOwnership({ kind: 'radio' });
        const generation = ownerGeneration;
        currentChannel = { url, url_resolved: stationUrl, name: name || 'Radio' };

        try {
            let session = getSession();
            if (!session) {
                await castContext.requestSession();
                session = getSession();
            }
            if (!session) throw new Error('Cast session not started.');
            const info = buildRadioMediaInfoOptions(stationUrl, name);
            const mediaInfo = buildMediaInfo(info);
            const request = new chrome.cast.media.LoadRequest(mediaInfo);
            request.autoplay = true;
            await session.loadMedia(request);
        } catch (err) {
            const cancelCode = chrome.cast?.ErrorCode?.CANCEL;
            const cancelled = err === cancelCode || err?.code === cancelCode
                || /cancel/i.test(String(err?.message || err || ''));
            if (generation === ownerGeneration && !alreadyRadio) {
                await abortFailedCast(null);
            }
            throw new Error(cancelled ? 'Cast cancelled' : 'Could not load stream on cast device.');
        }
        if (generation !== ownerGeneration) return; // superseded mid-load
        castDeviceName = readDeviceName();
        syncLocalCastFlagsFromRemote();
        emitCastStateChanged();
    },

    /** Stop a radio-owned cast; a TV-owned session is left untouched. */
    async stopRadioCast() {
        if (castOwner?.kind !== 'radio') return;
        await this.endSession();
    },

    setHostAudio(enabled) {
        hostAudioEnabled = Boolean(enabled);
        writeBool(HOST_AUDIO_KEY, hostAudioEnabled);
        if (castActiveSlotId) applyHostPlaybackState(castActiveSlotId);
        emitHostToggled();
        emitCastStateChanged();
    },

    setHostVideo(enabled) {
        hostVideoEnabled = Boolean(enabled);
        writeBool(HOST_VIDEO_KEY, hostVideoEnabled);
        if (castActiveSlotId) applyHostPlaybackState(castActiveSlotId);
        emitHostToggled();
        emitCastStateChanged();
    },

    toggleHostAudio() {
        this.setHostAudio(!hostAudioEnabled);
    },

    toggleHostVideo() {
        this.setHostVideo(!hostVideoEnabled);
    },

    async startCast(slotId, channel) {
        await this.ensureSdk();
        const url = (channel?.url_resolved || channel?.url || '').trim();
        if (!url) throw new Error('No stream URL');
        if (!isAbsoluteHttpUrl(url)) {
            throw new Error('Stream unreachable by Cast device');
        }

        const existing = getSession();
        const sameSlot = castOwner?.kind === 'tv' && castActiveSlotId === slotId && existing;

        if (sameSlot) {
            await this.stopCast();
            return;
        }

        // Explicit takeover from radio (or another TV slot): end first, announce.
        const takeover = takeoverMessageFor(castOwner, 'tv');
        if (existing && castOwner) {
            await this.endSession();
            if (takeover) showAppToast(takeover);
        }

        snapshotLocalPlayer(slotId);
        claimOwnership({ kind: 'tv', slotId });
        const generation = ownerGeneration;
        currentChannel = channel;

        try {
            let session = getSession();
            if (!session) {
                await castContext.requestSession();
                session = getSession();
            }
            if (!session) throw new Error('No cast session');
            await loadMediaOnSession(session, channel);
        } catch (err) {
            if (generation === ownerGeneration) await abortFailedCast(slotId);
            throw err;
        }
        if (generation !== ownerGeneration) return; // superseded mid-load
        castDeviceName = readDeviceName();

        applyHostPlaybackState(slotId);
        saveCastPersistedState();
        emitCastStateChanged();
    },

    async loadMedia(channel) {
        const session = getSession();
        if (!session || !this.isTvCasting()) return;
        currentChannel = channel;
        try {
            await loadMediaOnSession(session, channel);
        } catch (err) {
            // Channel switch while casting: keep session, surface error to caller
            castPlaying = false;
            emitCastStateChanged();
            throw err;
        }
        saveCastPersistedState();
        emitCastStateChanged();
    },

    play() {
        if (!this.isTvCasting()) return; // radio transport goes through the adapter
        const media = getMedia();
        const channel = currentChannel
            || multiViewRef?.slots?.[castActiveSlotId]?.player?.channel
            || null;
        if (!media && channel) {
            void this.loadMedia(channel);
            return;
        }
        if (remotePlayerController && remotePlayer?.isPaused) {
            remotePlayerController.playOrPause();
        } else if (media?.play) {
            media.play(null, () => {}, () => {});
        }
        castPlaying = true;
        emitCastStateChanged();
    },

    pause() {
        if (!this.isTvCasting()) return;
        const media = getMedia();
        if (remotePlayerController && remotePlayer && !remotePlayer.isPaused) {
            remotePlayerController.playOrPause();
        } else if (media?.pause) {
            media.pause(null, () => {}, () => {});
        }
        castPlaying = false;
        emitCastStateChanged();
    },

    togglePlayPause() {
        if (castPlaying) this.pause();
        else this.play();
    },

    stopMedia() {
        if (!this.isTvCasting()) return;
        const media = getMedia();
        if (remotePlayerController?.stop) {
            remotePlayerController.stop();
        } else if (media?.stop) {
            media.stop(null, () => {}, () => {});
        }
        castPlaying = false;
        emitCastStateChanged();
    },

    async stopCast() {
        await this.endSession();
    },

    stop() {
        return this.stopMedia();
    },

    setVolume(level) {
        if (!remotePlayer || !remotePlayerController) return;
        const clamped = Math.min(1, Math.max(0, level));
        remotePlayer.volumeLevel = clamped;
        remotePlayerController.setVolumeLevel();
        castVolume = clamped;
        castMuted = clamped === 0;
        emitCastVolumeChanged();
    },

    adjustVolume(delta) {
        const next = (typeof remotePlayer?.volumeLevel === 'number' ? remotePlayer.volumeLevel : castVolume)
            + delta;
        this.setVolume(next);
    },

    setMuted(muted) {
        if (!remotePlayer || !remotePlayerController) return;
        const next = Boolean(muted);
        if (remotePlayer.isMuted !== next) {
            remotePlayerController.muteOrUnmute();
        }
        castMuted = next;
        emitCastVolumeChanged();
    },

    toggleCastMute() {
        this.setMuted(!castMuted);
    },

    _onSessionEnded(restoreSlotId = castActiveSlotId) {
        const wasTv = castOwner?.kind === 'tv';
        const slot = restoreSlotId || (wasTv ? castActiveSlotId : null);
        const hadOwner = Boolean(castOwner);
        clearOwnership();
        currentChannel = null;
        castPlaying = false;
        clearCastPersistedState();
        if (slot) restoreLocalPlayer(slot);
        if (hadOwner) emitCastStateChanged();
    }
};
