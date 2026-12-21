/**
 * Static checks for the Magic Radio window geometry: the radio tile must match
 * the remote width (shared 260×200 base, remote-matching max clamps), the
 * outside (side) padding must not eat the tile width, and the radio's scale
 * floor must equal the remote's so the minimum size matches too.
 * Reads the landing CSS (imports inlined) and the shared geometry module.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCssWithImports } from './helpers/readCssWithImports.mjs';
import {
    RADIO_SCALE_MIN,
    SCALE_MIN,
    RADIO_BASE_W,
    REMOTE_BASE_W
} from '../js/ui/moduleScaleResize.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const css = readCssWithImports(join(root, 'css/tv-landing.css'));

test('the radio dialog CSS fallback uses the shared 260×200 base', () => {
    const dialog = css.match(/\.radio-module \.radio-module__dialog\s*\{([^}]*)\}/);
    assert.ok(dialog, 'radio dialog rule exists');
    assert.match(dialog[1], /width:\s*calc\(260px \* var\(--radio-scale, 1\)\)/,
        'width falls back to the remote base (260px)');
    assert.match(dialog[1], /height:\s*calc\(200px \* var\(--radio-scale, 1\)\)/,
        'height falls back to the radio base (200px)');
    assert.match(dialog[1], /min-width:\s*calc\(260px \* var\(--radio-scale, 1\)\)/,
        'min-width cannot push the box past the remote width');
    assert.match(dialog[1], /min-height:\s*calc\(200px \* var\(--radio-scale, 1\)\)/);
    assert.match(dialog[1], /max-width:\s*calc\(100vw - 3rem\)/,
        'max-width mirrors the remote (VIEW_PAD = 24)');
    assert.match(dialog[1], /max-height:\s*calc\(100vh - 3rem\)/);
    assert.doesNotMatch(css, /calc\(340px/, 'stale pre-unification width is gone');
    assert.doesNotMatch(css, /calc\(280px/, 'stale pre-unification min-width is gone');
});

test('the radio scale floor equals the remote scale floor', () => {
    assert.equal(RADIO_SCALE_MIN, SCALE_MIN);
    assert.equal(Math.round(RADIO_BASE_W * RADIO_SCALE_MIN), Math.round(REMOTE_BASE_W * SCALE_MIN));
});

test('the radio body side padding no longer eats the tile width', () => {
    const rules = [...css.matchAll(/\.radio-module__body\s*\{([^{}]*)\}/g)];
    const paddingRule = rules.map((r) => r[1]).find((b) => /padding:/.test(b));
    assert.ok(paddingRule, 'radio body padding rule exists');
    assert.match(
        paddingRule,
        /padding:\s*calc\(2px \* var\(--radio-scale, 1\)\) calc\(4px \* var\(--radio-scale, 1\)\) calc\(6px \* var\(--radio-scale, 1\)\)/,
        'side padding reduced from 12px to 4px'
    );
    assert.doesNotMatch(paddingRule, /calc\(12px \* var\(--radio-scale, 1\)\)/,
        'side padding is no longer 12px');
});
