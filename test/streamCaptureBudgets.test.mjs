/** Budget invariants for js/tiles/streamCapture.js offscreen HLS captures.
 *
 * The media-ready gate must not fire before hls.js's own load timeout,
 * and the overall cap must leave room for the post-ready frame poll.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    CAPTURE_BUDGET_MS,
    CAPTURE_BUDGET_BUSY_MS,
    MEDIA_READY_TIMEOUT,
    MEDIA_READY_BUSY_MS,
    FRAME_POLL_MS,
    HLS_LOAD_TIMEOUT_MS,
    BUSY_HLS_LOAD_TIMEOUT_MS,
    CAPTURE_HLS_CONFIG,
    captureHlsConfig,
    captureBudgets,
    isHardCaptureFail
} from '../js/tiles/streamCapture.js';

test('idle budgets: media-ready gate matches the hls.js load timeout', () => {
    assert.equal(MEDIA_READY_TIMEOUT, HLS_LOAD_TIMEOUT_MS);
    assert.equal(HLS_LOAD_TIMEOUT_MS, 8000);
    // overall must cover media-ready (8000) + post-ready poll floor (2000) + slack
    assert.ok(CAPTURE_BUDGET_MS >= MEDIA_READY_TIMEOUT + FRAME_POLL_MS,
        `overall ${CAPTURE_BUDGET_MS} must fit media(${MEDIA_READY_TIMEOUT}) + poll(${FRAME_POLL_MS})`);
    assert.ok(CAPTURE_BUDGET_MS > MEDIA_READY_TIMEOUT);
});

test('busy budgets stay tighter than idle', () => {
    assert.equal(MEDIA_READY_BUSY_MS, BUSY_HLS_LOAD_TIMEOUT_MS);
    assert.equal(BUSY_HLS_LOAD_TIMEOUT_MS, 3000);
    assert.ok(CAPTURE_BUDGET_BUSY_MS <= CAPTURE_BUDGET_MS);
    assert.ok(CAPTURE_BUDGET_BUSY_MS > MEDIA_READY_BUSY_MS);
});

test('captureBudgets shape follows the busy flag', () => {
    const idle = captureBudgets();
    const busy = captureBudgets(true);
    assert.equal(idle.overall, CAPTURE_BUDGET_MS);
    assert.equal(idle.media, MEDIA_READY_TIMEOUT);
    assert.equal(idle.poll, FRAME_POLL_MS);
    assert.equal(busy.overall, CAPTURE_BUDGET_BUSY_MS);
    assert.equal(busy.media, MEDIA_READY_BUSY_MS);
    assert.ok(busy.poll < idle.poll);
});

test('CAPTURE_HLS_CONFIG uses the shared load timeout constant', () => {
    assert.equal(CAPTURE_HLS_CONFIG.manifestLoadingTimeOut, HLS_LOAD_TIMEOUT_MS);
    assert.equal(CAPTURE_HLS_CONFIG.levelLoadingTimeOut, HLS_LOAD_TIMEOUT_MS);
    assert.equal(CAPTURE_HLS_CONFIG.fragLoadingTimeOut, HLS_LOAD_TIMEOUT_MS);
});

test('captureHlsConfig picks the tighter busy variant', () => {
    assert.equal(captureHlsConfig(false), CAPTURE_HLS_CONFIG);
    const busy = captureHlsConfig(true);
    assert.equal(busy.manifestLoadingTimeOut, BUSY_HLS_LOAD_TIMEOUT_MS);
    assert.equal(busy.levelLoadingTimeOut, BUSY_HLS_LOAD_TIMEOUT_MS);
    assert.equal(busy.fragLoadingTimeOut, BUSY_HLS_LOAD_TIMEOUT_MS);
    // Idle config untouched by the busy variant.
    assert.equal(CAPTURE_HLS_CONFIG.manifestLoadingTimeOut, HLS_LOAD_TIMEOUT_MS);
});

test('isHardCaptureFail only treats media/hls-lib as hard', () => {
    assert.equal(isHardCaptureFail('media'), true);
    assert.equal(isHardCaptureFail('hls-lib'), true);
    assert.equal(isHardCaptureFail('timeout'), false);
    assert.equal(isHardCaptureFail('black'), false);
    assert.equal(isHardCaptureFail(null), false);
});
