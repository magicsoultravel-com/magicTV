import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    deriveCastPlaying,
    sniffCastContentType,
    buildCastLoadAttempts,
    buildMediaInfoOptions,
    formatCastError,
    resolveHostPlayback,
    takeoverMessageFor,
    radioCastContentType,
    buildRadioMediaInfoOptions
} from '../js/cast/chromecastManager.js';
import {
    buildTileHoverHtml,
    buildTileVolRockerHtml,
    buildTileCastVolRockerHtml,
    hydrateTileHoverControls
} from '../js/ui/tileHoverControls.js';

test('buildTileHoverHtml includes cast and dual rows', () => {
    const html = buildTileHoverHtml('corner');
    assert.match(html, /data-controls-row="cast"/);
    assert.match(html, /data-controls-row="local"/);
    assert.match(html, />CAST</);
    assert.match(html, /data-tile-action="cast"/);
    assert.match(html, /data-cast-toggle="host-video"/);
    assert.match(html, /data-cast-toggle="host-audio"/);
    assert.match(html, /data-controls-target="cast"/);
    assert.match(html, /data-controls-target="local"/);
    assert.equal((html.match(/data-tile-action="cast"/g) || []).length, 1);

    const castRow = html.slice(
        html.indexOf('data-controls-row="cast"'),
        html.indexOf('data-controls-row="local"')
    );
    assert.doesNotMatch(castRow, /data-tile-action="browse"/);
    assert.doesNotMatch(castRow, /data-tile-action="pip"/);
    assert.doesNotMatch(castRow, /data-tile-action="fullscreen"/);
    assert.doesNotMatch(castRow, /data-tile-action="fav"/);
    assert.doesNotMatch(castRow, /data-tile-action="cast"/);
    assert.match(castRow, /data-tile-action="play"/);
    assert.match(castRow, /data-tile-action="stop"/);
    assert.match(castRow, /data-tile-action="mute"/);
    assert.doesNotMatch(castRow, /data-tile-action="cast-vol-down"/);
    assert.doesNotMatch(castRow, /data-tile-action="cast-vol-up"/);
    assert.doesNotMatch(castRow, /data-tile-action="vol-up"/);
    assert.doesNotMatch(castRow, /data-tile-action="vol-down"/);

    const localRow = html.slice(html.indexOf('data-controls-row="local"'));
    assert.doesNotMatch(localRow, /data-tile-action="cast-vol-down"/);
    assert.doesNotMatch(localRow, /data-tile-action="cast-vol-up"/);
    assert.doesNotMatch(localRow, /data-tile-action="vol-up"/);
    assert.doesNotMatch(localRow, /data-tile-action="vol-down"/);
    assert.doesNotMatch(localRow, /data-tile-vol-pct/);
});

test('cast popout carries independent host-video and host-audio toggles', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');

    for (const variant of ['corner', 'center']) {
        const html = buildTileHoverHtml(variant);
        const popoutStart = html.indexOf('tv-controls__cast-popout');
        assert.ok(popoutStart !== -1, `${variant}: cast popout markup`);

        const popout = html.slice(popoutStart, html.indexOf('</div>', popoutStart));
        assert.equal((popout.match(/data-cast-toggle=/g) || []).length, 2,
            `${variant}: exactly two host toggles`);
        assert.match(popout,
            /data-cast-toggle="host-video" title="Video on host PC" aria-label="Video on host PC" aria-pressed="false"/,
            `${variant}: host video toggle starts off`);
        assert.match(popout,
            /data-cast-toggle="host-audio" title="Audio on host PC" aria-label="Audio on host PC" aria-pressed="false"/,
            `${variant}: host audio toggle starts off`);
        assert.ok(popout.indexOf('host-video') < popout.indexOf('host-audio'),
            `${variant}: video toggle comes first`);
    }

    // Audio-only mode hides the picture without tearing the <video> out of the page.
    const playerCss = readFileSync(join(root, 'css/components/player.css'), 'utf8');
    assert.match(playerCss,
        /\.tv-player-tile\.is-host-audio \.tv-playback-surface[^{]*\{\s*visibility: hidden;/,
        'hidden picture keeps the element (and its audio) alive');
    assert.match(playerCss,
        /\.tv-player-tile\.is-host-audio[^{]*__poster:not\(\.is-hidden\)[^{]*\{\s*display: block;/,
        'poster stands in for the hidden picture');
});

test('resolveHostPlayback keeps the local element decoding for host audio', () => {
    // Neither flag: the receiver owns playback, the host tile stays quiet.
    assert.deepEqual(resolveHostPlayback({ hostVideo: false, hostAudio: false }),
        { shouldPlay: false, shouldMute: true });
    // Video only: picture on the host, still muted.
    assert.deepEqual(resolveHostPlayback({ hostVideo: true, hostAudio: false }),
        { shouldPlay: true, shouldMute: true });
    // Audio only: paused video has no soundtrack, so it has to keep playing.
    assert.deepEqual(resolveHostPlayback({ hostVideo: false, hostAudio: true }),
        { shouldPlay: true, shouldMute: false });
    assert.deepEqual(resolveHostPlayback({ hostVideo: true, hostAudio: true }),
        { shouldPlay: true, shouldMute: false });
    // Missing/empty state falls back to "receiver only".
    assert.deepEqual(resolveHostPlayback(), { shouldPlay: false, shouldMute: true });
    assert.deepEqual(resolveHostPlayback({}), { shouldPlay: false, shouldMute: true });
});

test('buildTileHoverHtml puts the drag grab handle first in the local row', () => {
    for (const variant of ['corner', 'center']) {
        const html = buildTileHoverHtml(variant);
        assert.equal((html.match(/data-tile-drag-handle/g) || []).length, 1,
            `${variant}: exactly one grab handle`);

        const castRow = html.slice(
            html.indexOf('data-controls-row="cast"'),
            html.indexOf('data-controls-row="local"')
        );
        assert.doesNotMatch(castRow, /data-tile-drag-handle/, `${variant}: handle is not in the cast row`);

        const localRow = html.slice(html.indexOf('data-controls-row="local"'));
        const handleIdx = localRow.indexOf('data-tile-drag-handle');
        assert.ok(handleIdx !== -1, `${variant}: handle lives in the local row`);
        assert.ok(handleIdx < localRow.indexOf('data-tile-action="browse"'),
            `${variant}: handle sits left of the first control`);

        const tag = localRow.slice(localRow.lastIndexOf('<button', handleIdx), localRow.indexOf('>', handleIdx) + 1);
        assert.match(tag, /tv-controls__grab-btn/);
        assert.match(tag, /aria-label="Drag this screen"/);
        // The press has to fall through to the free-layout drag handler.
        assert.doesNotMatch(tag, /data-tile-action/);
        assert.doesNotMatch(tag, /data-controls-target/);
    }
});

test('buildTileVolRockerHtml is outside the hover strip', () => {
    const html = buildTileVolRockerHtml('local');
    assert.match(html, /tv-player-tile__vol-rocker/);
    assert.match(html, /data-tile-action="vol-up"/);
    assert.match(html, /data-tile-action="vol-down"/);
    assert.match(html, /data-tile-vol-pct/);
    assert.doesNotMatch(html, /data-controls-row/);
});

test('buildTileCastVolRockerHtml has cast icon and cast target volume controls', () => {
    const html = buildTileCastVolRockerHtml();
    assert.match(html, /tv-player-tile__vol-rocker--cast/);
    assert.match(html, /data-tile-cast-vol-rocker/);
    assert.match(html, /data-tile-cast-vol-pct/);
    assert.match(html, /tv-player-tile__rocker-cast-icon/);
    assert.match(html, /data-controls-target="cast"/);
    assert.match(html, /data-tile-action="vol-up"/);
    assert.match(html, /data-tile-action="vol-down"/);
    assert.doesNotMatch(html, /data-controls-row/);
});

test('buildTileHoverHtml center variant includes mosaic controls', () => {
    const html = buildTileHoverHtml('center');
    assert.match(html, /data-tile-action="mute-all"/);
    assert.doesNotMatch(html, /data-tile-action="swap"/);
});

test('shield is one button that slides out the three levels, in order', () => {
    for (const variant of ['corner', 'center']) {
        const html = buildTileHoverHtml(variant);
        const localRow = html.slice(html.indexOf('data-controls-row="local"'));

        assert.equal((localRow.match(/data-tile-action="shield"/g) || []).length, 1,
            `${variant}: exactly one shield button`);
        assert.match(localRow, /tv-controls__shield-wrap/, `${variant}: popout needs its wrap`);
        assert.match(localRow, /tv-controls__shield-popout/, `${variant}: options live in the popout`);
        assert.equal((localRow.match(/tv-controls__shield-opt/g) || []).length, 3,
            `${variant}: three options`);

        const levels = [...localRow.matchAll(/data-tile-action="shield-(off|basic|strict)"/g)]
            .map((match) => match[1]);
        assert.deepEqual(levels, ['off', 'basic', 'strict'],
            `${variant}: least → most restrictive`);

        // Host glyph comes first; the options are its slide-out (not extra strip buttons).
        const host = localRow.indexOf('data-tile-action="shield"');
        const popout = localRow.indexOf('tv-controls__shield-popout');
        const off = localRow.indexOf('data-tile-action="shield-off"');
        assert.ok(host < popout && popout < off, `${variant}: options are after the glyph`);

        assert.match(localRow,
            /data-tile-action="shield-off" data-controls-target="local" title="[^"]+" aria-label="Page shield: Off"/,
            `${variant}: options carry a target and a hint`);
    }
});

test('fullscreen hosts the pop-out as a slide-out; favourites left the tile chrome', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');

    for (const variant of ['corner', 'center']) {
        const html = buildTileHoverHtml(variant);
        const localRow = html.slice(html.indexOf('data-controls-row="local"'));

        // Favourites are remote-only now — no star in any tile strip.
        assert.doesNotMatch(html, /data-tile-action="fav"/, `${variant}: no favourite button`);

        assert.equal((localRow.match(/data-tile-action="pip"/g) || []).length, 1,
            `${variant}: exactly one pop-out button`);
        const wrap = localRow.indexOf('tv-controls__fullscreen-wrap');
        const fullscreen = localRow.indexOf('data-tile-action="fullscreen"');
        const popout = localRow.indexOf('tv-controls__fullscreen-popout');
        const pip = localRow.indexOf('data-tile-action="pip"');
        assert.ok(wrap !== -1 && fullscreen !== -1 && popout !== -1 && pip !== -1,
            `${variant}: fullscreen wrap + pop-out markup`);
        assert.ok(wrap < fullscreen && fullscreen < popout && popout < pip,
            `${variant}: pop-out slides out of the fullscreen button`);
        assert.match(localRow,
            /data-tile-action="pip" data-controls-target="local" title="Pop out" aria-label="Pop out"/,
            `${variant}: pop-out carries the local target`);
    }

    // The slide-out reuses the shared popout recipe in player.css …
    const playerCss = readFileSync(join(root, 'css/components/player.css'), 'utf8');
    assert.match(playerCss, /\.tv-controls__fullscreen-wrap:hover \.tv-controls__fullscreen-popout,/);
    assert.match(playerCss, /\.tv-controls__fullscreen-wrap:focus-within \.tv-controls__fullscreen-popout,/);
    assert.match(playerCss, /\.tv-controls__fullscreen-popout \.tv-controls__btn,/);
    // … and the mode CSS hides it where pop-out cannot work.
    const youtubeCss = readFileSync(join(root, 'css/components/youtube.css'), 'utf8');
    assert.match(youtubeCss, /\.tv-player-tile\.is-youtube \.tv-controls__fullscreen-popout,/);
    const webCss = readFileSync(join(root, 'css/components/webstream.css'), 'utf8');
    assert.match(webCss, /\.tv-player-tile\.is-webpage \.tv-controls__fullscreen-popout,/);
});


test('hydrateTileHoverControls replaces hover content once', () => {
    const mosaic = { dataset: {}, querySelectorAll: () => [] };
    const origDoc = globalThis.document;
    globalThis.document = {
        getElementById(id) {
            return id === 'player-mosaic' ? mosaic : null;
        }
    };
    try {
        hydrateTileHoverControls();
        assert.equal(mosaic.dataset.hoverHydrated, '1');
    } finally {
        globalThis.document = origDoc;
    }
});

test('deriveCastPlaying is false for idle, missing media, and paused', () => {
    assert.equal(deriveCastPlaying(null, null), false);
    assert.equal(deriveCastPlaying({}, null), false);
    assert.equal(deriveCastPlaying({ playerState: 'IDLE' }, null), false);
    assert.equal(deriveCastPlaying({ isPaused: false, playerState: 'IDLE' }, { playerState: 'IDLE' }), false);
    assert.equal(deriveCastPlaying({ playerState: 'PAUSED' }, { playerState: 'PAUSED' }), false);
    assert.equal(deriveCastPlaying({ playerState: 'STOPPED' }, null), false);
});

test('deriveCastPlaying is true for PLAYING, BUFFERING, and LOADING', () => {
    assert.equal(deriveCastPlaying({ playerState: 'PLAYING' }, null), true);
    assert.equal(deriveCastPlaying({ playerState: 'BUFFERING' }, { playerState: 'BUFFERING' }), true);
    assert.equal(deriveCastPlaying({ playerState: 'LOADING' }, null), true);
    assert.equal(deriveCastPlaying(null, { playerState: 'playing' }), true);
});

test('sniffCastContentType prefers apple MPEG-URL for m3u8', () => {
    assert.equal(
        sniffCastContentType('https://example.com/live.m3u8'),
        'application/vnd.apple.mpegurl'
    );
    assert.equal(
        sniffCastContentType('https://cdn.example/stream?format=m3u8'),
        'application/vnd.apple.mpegurl'
    );
    assert.equal(
        sniffCastContentType('https://example.com/video.mp4'),
        'application/x-mpegURL'
    );
});

test('buildCastLoadAttempts orders TS then FMP4 then no hint', () => {
    const attempts = buildCastLoadAttempts('https://x.test/a.m3u8');
    assert.equal(attempts.length, 4);
    assert.equal(attempts[0].contentType, 'application/vnd.apple.mpegurl');
    assert.equal(attempts[0].segment, 'TS');
    assert.equal(attempts[1].segment, 'FMP4');
    assert.equal(attempts[2].segment, null);
    assert.equal(attempts[3].contentType, 'application/x-mpegURL');
    assert.equal(attempts[3].segment, 'TS');
});

test('buildMediaInfoOptions includes logo when absolute http(s)', () => {
    const withLogo = buildMediaInfoOptions({
        url_resolved: 'https://x.test/a.m3u8',
        name: 'News',
        logo: 'https://cdn.test/logo.png'
    });
    assert.equal(withLogo.title, 'News');
    assert.equal(withLogo.logo, 'https://cdn.test/logo.png');
    assert.equal(withLogo.contentType, 'application/vnd.apple.mpegurl');

    const relative = buildMediaInfoOptions({
        url: 'https://x.test/a.m3u8',
        logo: '/relative.png'
    });
    assert.equal(relative.logo, '');
});

test('formatCastError maps load failures to short toasts', () => {
    assert.equal(formatCastError(null), 'Cast failed');
    assert.equal(
        formatCastError(new Error('Cast load did not start — stream unreachable by Cast device')),
        'Stream unreachable by Cast device'
    );
    assert.equal(
        formatCastError(new Error('Cast load failed — stream may be blocked for Chromecast')),
        'Cast load failed — stream may be blocked for Chromecast'
    );
    assert.match(formatCastError(new Error('cancel')), /cancel/i);
});

test('takeoverMessageFor announces cross-kind takeover only', () => {
    assert.equal(takeoverMessageFor(null, 'tv'), null);
    assert.equal(takeoverMessageFor(null, 'radio'), null);
    assert.equal(takeoverMessageFor({ kind: 'tv', slotId: 'center' }, 'tv'), null);
    assert.equal(takeoverMessageFor({ kind: 'radio' }, 'radio'), null);
    assert.equal(takeoverMessageFor({ kind: 'tv', slotId: 'center' }, 'radio'),
        'Stopped TV cast — started radio');
    assert.equal(takeoverMessageFor({ kind: 'radio' }, 'tv'),
        'Stopped radio cast — started TV');
});

test('radioCastContentType maps audio stream extensions', () => {
    assert.equal(radioCastContentType('https://x.test/live.aac'), 'audio/aac');
    assert.equal(radioCastContentType('https://x.test/live.ogg?token=1'), 'audio/ogg');
    assert.equal(radioCastContentType('https://x.test/live.oga'), 'audio/ogg');
    assert.equal(radioCastContentType('https://x.test/live.m3u8'), 'application/x-mpegURL');
    assert.equal(radioCastContentType('https://x.test/live.mp3'), 'audio/mpeg');
    assert.equal(radioCastContentType('https://x.test/stream'), 'audio/mpeg');
    assert.equal(radioCastContentType(''), 'audio/mpeg');
});

test('buildRadioMediaInfoOptions defaults title and trims url', () => {
    const info = buildRadioMediaInfoOptions('  https://x.test/live.aac  ', 'Jazz FM');
    assert.equal(info.url, 'https://x.test/live.aac');
    assert.equal(info.contentType, 'audio/aac');
    assert.equal(info.title, 'Jazz FM');
    assert.equal(info.segment, null);
    assert.equal(buildRadioMediaInfoOptions('https://x.test/a.mp3').title, 'Radio');
});

test('unified cast core is the single CastContext owner', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const core = readFileSync(join(root, 'js/cast/chromecastManager.js'), 'utf8');
    const adapter = readFileSync(join(root, 'js/radio/radioCast.js'), 'utf8');

    // Core owns the singleton exactly once; adapter must not touch it directly.
    assert.equal((core.match(/CastContext\.getInstance\(\)/g) || []).length, 1);
    assert.equal((core.match(/setOptions\(/g) || []).length, 1);
    assert.equal((core.match(/new cast\.framework\.RemotePlayer\(/g) || []).length, 1);
    assert.doesNotMatch(adapter, /CastContext\.getInstance|setOptions\(|new cast\.framework\.RemotePlayer/);
    assert.match(adapter, /ChromecastManager\.startRadioCast/);
    assert.match(adapter, /ChromecastManager\.isRadioCasting\(\)/);

    // Legacy per-surface cast events are gone; both surfaces share one event.
    for (const src of [core, adapter]) {
        assert.doesNotMatch(src, /tv:cast_state_changed|tv:cast_volume_changed|tv:cast_host_toggled|radio:cast_state_changed|radio:cast_session_sync/);
    }
    assert.match(core, /'cast:state_changed'/);
    assert.match(core, /'cast:host_toggled'/);
});

test('cast event consumers listen to the unified namespace', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const multiView = readFileSync(join(root, 'js/multiView.js'), 'utf8');
    const radioModule = readFileSync(join(root, 'js/ui/radioModule.js'), 'utf8');
    const playerChrome = readFileSync(join(root, 'js/ui/playerChrome.js'), 'utf8');

    assert.match(multiView, /addEventListener\('cast:state_changed'/);
    assert.match(multiView, /addEventListener\('cast:host_toggled'/);
    assert.match(radioModule, /addEventListener\('cast:state_changed'/);
    assert.match(playerChrome, /addEventListener\('cast:state_changed'/);
    for (const src of [multiView, radioModule, playerChrome]) {
        assert.doesNotMatch(src, /tv:cast_|radio:cast_/);
    }
});

test('radio cast queries are ownership-scoped (station click / close safe)', () => {
    const root = join(dirname(fileURLToPath(import.meta.url)), '..');
    const adapter = readFileSync(join(root, 'js/radio/radioCast.js'), 'utf8');
    const player = readFileSync(join(root, 'js/radio/radioPlayer.js'), 'utf8');

    // isCasting means "radio owns", so the playStation reload path and the
    // stop-on-close path can never fire during a TV-owned cast.
    assert.match(adapter, /isCasting\(\) \{[^}]*isRadioCasting\(\)/s);
    assert.match(adapter, /stopAll\(\)[^}]*stopRadioCast/);
    assert.match(player, /if \(RadioCast\.isCasting\(\)\) \{[\s\S]*?castStation/);
    assert.match(player, /if \(RadioCast\.isCasting\(\)\) \{[\s\S]*?stopAll/);
});
