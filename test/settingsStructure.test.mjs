/**
 * Static markup/CSS checks for the tabbed settings panel:
 * Appearance / Preferences / About tabs, the Appearance → Remote → Transitions
 * stacking, the Remote quick preview and the select/label font-size match.
 * Reads index.html + css — does not boot the app.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const html = readFileSync(join(root, 'index.html'), 'utf8');
const settingsCss = readFileSync(join(root, 'css/components/settings.css'), 'utf8');
const catalogCss = readFileSync(join(root, 'css/components/catalog.css'), 'utf8');

const TABS = ['appearance', 'preferences', 'about'];

/** Body of one tab panel: from its opening div to the next tabpanel (or EOF). */
function panelSlice(tab) {
    const start = html.indexOf(`id="settings-${tab}-panel"`);
    assert.ok(start > 0, `missing ${tab} tab panel`);
    const next = html.indexOf('<div class="settings-tab-panel', start + 1);
    return next === -1 ? html.slice(start) : html.slice(start, next);
}

/** Top-level `.settings-section` chunks of a panel, in DOM order. */
function sections(slice) {
    const starts = [...slice.matchAll(/<h3 class="settings-section__title">/g)].map((m) => m.index);
    return starts.map((at, i) => slice.slice(at, starts[i + 1] ?? slice.length));
}

function sectionTitle(chunk) {
    const m = chunk.match(/<h3 class="settings-section__title">[\s\S]*?<\/svg>\s*([^<]+?)\s*<\/h3>/);
    assert.ok(m, 'section title missing');
    return m[1].trim();
}

function itemLabels(chunk) {
    return [...chunk.matchAll(/<label class="settings-section__label"[^>]*>([^<]+)<\/label>/g)].map((m) => m[1].trim());
}

test('settings panel splits into Appearance / Preferences / About tabs', () => {
    const bar = html.slice(html.indexOf('class="settings-tab-bar"'), html.indexOf('class="settings-tab-panel'));
    const buttons = [...bar.matchAll(/<button[^>]*data-settings-tab="([a-z]+)"[^>]*>([^<]+)<\/button>/g)];
    assert.deepEqual(buttons.map((m) => m[1]), TABS, 'tab order');
    assert.deepEqual(buttons.map((m) => m[2].trim()), ['Appearance', 'Preferences', 'About']);

    for (const [i, tab] of TABS.entries()) {
        const btn = buttons[i][0];
        assert.match(btn, new RegExp(`id="settings-tab-${tab}"`));
        assert.match(btn, /role="tab"/);
        assert.match(btn, new RegExp(`aria-controls="settings-${tab}-panel"`));
        assert.match(btn, new RegExp(`aria-selected="${i === 0}"`));
        assert.equal(/is-active/.test(btn), i === 0, `${tab} active state`);
    }

    const panels = [...html.matchAll(
        /<div class="settings-tab-panel( is-hidden)?" id="settings-([a-z]+)-panel" data-settings-tab="([a-z]+)" role="tabpanel" aria-labelledby="settings-tab-([a-z]+)">/g
    )];
    assert.deepEqual(panels.map((m) => m[2]), TABS, 'panel order matches the tab bar');
    for (const [i, panel] of panels.entries()) {
        assert.equal(panel[3], TABS[i], 'panel data-settings-tab matches its id');
        assert.equal(panel[4], TABS[i], 'panel is labelled by its tab button');
        assert.equal(Boolean(panel[1]), i !== 0, `${TABS[i]} starts ${i === 0 ? 'visible' : 'hidden'}`);
    }
});

test('Appearance tab stacks Appearance → Remote → Transitions', () => {
    const chunks = sections(panelSlice('appearance'));
    assert.deepEqual(chunks.map(sectionTitle), ['Appearance', 'Remote', 'Transitions']);
    // Remote keeps its controls in the tab's middle section, ahead of Transitions.
    const remote = chunks[1];
    assert.match(remote, /id="remote-texture-select"/);
    assert.match(remote, /id="remote-module-opacity-slider"/);
});

test('Appearance controls are ordered down to the live preview', () => {
    const [appearance] = sections(panelSlice('appearance'));
    assert.deepEqual(itemLabels(appearance), [
        'Theme',
        'Font',
        'Main 1, 2, 3',
        'Flip 1, 2, 3',
        'Primary / Secondary',
        'Normal / Light',
        'Primary, secondary, muted',
        'TV empty space transparency',
        'Non-visited accent',
        'Catalog chrome',
        'Screen dim',
        'Show session play time on TVs',
        'Show total play time on TVs',
        'Active Tile',
        'Visited accent',
        'Text Size',
        'Tile Width',
        'List Width'
    ]);

    // Width sliders feed the preview, so both previews and the reset button trail them.
    const ids = ['list-width-slider', 'appearance-preview-tile', 'appearance-preview-list', 'reset-appearance-btn'];
    let cursor = -1;
    for (const id of ids) {
        const at = appearance.indexOf(`id="${id}"`);
        assert.ok(at > cursor, `${id} follows the previous control`);
        cursor = at;
    }
    assert.match(appearance, /settings-preview__variant-label">Tile</);
    assert.match(appearance, /settings-preview__variant-label">List</);
});

test('Remote section carries the six remote controls plus a quick preview', () => {
    const remote = sections(panelSlice('appearance'))[1];
    assert.deepEqual(itemLabels(remote), [
        'Remote texture',
        'Remote module opacity',
        'Remote buttons',
        'Auto-hide UI when idle',
        'Idle delay before fade',
        'Idle fade duration'
    ]);

    const ids = [
        'remote-texture-select',
        'remote-module-opacity-slider',
        'remote-button-shape-select',
        'remote-idle-fade-enabled',
        'remote-idle-delay-slider',
        'remote-idle-fade-slider'
    ];
    let cursor = -1;
    for (const id of ids) {
        const at = remote.indexOf(`id="${id}"`);
        assert.ok(at > cursor, `${id} follows the previous control`);
        cursor = at;
    }

    // Quick preview paints one sample row per texture sample, after the sliders.
    const rows = remote.match(/class="settings-remote-preview__row"/g) || [];
    assert.equal(rows.length, 2, 'exactly two preview rows');
    assert.match(remote, /id="remote-idle-fade-value">[\s\S]*?settings-remote-preview__rows/);
    assert.doesNotMatch(remote, /reset-appearance-btn/, 'reset stays with the Appearance section');
});

test('Transitions section keeps its four transition selects', () => {
    const transitions = sections(panelSlice('appearance'))[2];
    assert.deepEqual(itemLabels(transitions), ['Chan switch mode', 'Channel switch', 'View transition', 'Shutdown']);
    assert.deepEqual(
        [...transitions.matchAll(/<select id="([^"]+)"/g)].map((m) => m[1]),
        ['chan-switch-mode-select', 'swap-transition-select', 'catalog-transition-select', 'shutdown-transition-select']
    );
});

test('selects match the settings label font-size', () => {
    assert.match(settingsCss, /\.settings-section__label\s*\{[^}]*font-size:\s*0\.875rem/s);
    assert.match(settingsCss, /\.settings-section__control select\s*\{[^}]*font-size:\s*0\.875rem/s);
});

test('tab bar and remote quick preview have styles', () => {
    assert.match(settingsCss, /\.settings-tab-bar\s*\{[^}]*display:\s*flex/s);
    assert.match(settingsCss, /\.settings-tab-btn\.is-active\s*\{[^}]*color:\s*var\(--tv-primary\)/s);
    assert.match(settingsCss, /\.settings-tab-panel\s*\{[^}]*display:\s*flex/s);
    assert.match(catalogCss, /\.settings-remote-preview__rows\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column/s);
    assert.match(catalogCss, /\.settings-remote-preview__row\s*\{[^}]*height:\s*26px/s);
});

test('index.html keeps balanced <div> markup', () => {
    const open = (html.match(/<div\b/g) || []).length;
    const close = (html.match(/<\/div>/g) || []).length;
    assert.equal(open, close, 'unbalanced <div> tags');
});
