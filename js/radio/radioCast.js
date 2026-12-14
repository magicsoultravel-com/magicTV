/**
 * Radio Google Cast — thin adapter over the unified cast core.
 *
 * The core (`js/cast/chromecastManager.js`) owns the one CastContext, the one
 * RemotePlayer, and session ownership ({kind:'tv'} | {kind:'radio'} | null).
 * This adapter only maps radio state (host-audio pref) onto core calls and
 * answers ownership-scoped queries, so `RadioCast.isCasting()` means "radio
 * owns the session" — never "some cast is active". That scoping is what
 * keeps radio station clicks / module close from disturbing a TV cast.
 */
import { ChromecastManager, buildCastStateSnapshot } from '../cast/chromecastManager.js';
import { loadRadioState, patchRadioState } from './radioState.js';

export const RadioCast = {
    hostAudioEnabled: loadRadioState().castHostAudio === true,
    initPromise: null,

    /** Ensure the cast SDK/context exist (core-owned; no TV-slot restore). */
    async init() {
        if (this.initPromise) return this.initPromise;
        this.initPromise = ChromecastManager.ensureReady()
            .catch((e) => { console.warn('Radio Cast init failed:', e); })
            .finally(() => { this.initPromise = null; });
        return this.initPromise;
    },

    /** True only when radio owns the cast session. */
    isCasting() {
        return ChromecastManager.isRadioCasting();
    },

    getDeviceName() {
        return ChromecastManager.getDeviceName();
    },

    getHostAudio() {
        return this.hostAudioEnabled === true;
    },

    setHostAudio(enabled) {
        this.hostAudioEnabled = enabled === true;
        patchRadioState({ castHostAudio: this.hostAudioEnabled });
        window.dispatchEvent(new CustomEvent('cast:state_changed', {
            detail: buildCastStateSnapshot()
        }));
        return this.hostAudioEnabled;
    },

    toggleHostAudio() {
        return this.setHostAudio(!this.hostAudioEnabled);
    },

    getCastVolume() {
        return ChromecastManager.getCastVolume();
    },

    isCastMuted() {
        return ChromecastManager.isCastMuted();
    },

    isCastPlaying() {
        return ChromecastManager.isRadioCasting() && ChromecastManager.isCastPlaying();
    },

    setCastVolume(level) {
        if (!this.isCasting()) return;
        ChromecastManager.setVolume(level);
    },

    adjustCastVolume(delta) {
        if (!this.isCasting()) return;
        ChromecastManager.adjustVolume(delta);
    },

    toggleCastMute() {
        if (!this.isCasting()) return;
        ChromecastManager.toggleCastMute();
    },

    /** Start/retune a radio cast through the core (announced takeover from TV). */
    async castStation(url, name) {
        await ChromecastManager.startRadioCast(url, name);
    },

    /** Stop the cast only when radio owns it; a TV cast is left alone. */
    async stopAll() {
        await ChromecastManager.stopRadioCast();
    }
};
