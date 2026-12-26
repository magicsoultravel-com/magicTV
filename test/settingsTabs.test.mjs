/** Unit tests for js/ui/settingsTabs.js — fake DOM, no browser. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initSettingsTabs } from '../js/ui/settingsTabs.js';

const TABS = ['appearance', 'preferences', 'about'];

function makeClassList(initial = []) {
    const set = new Set(initial);
    return {
        toggle(name, force) {
            if (force === undefined) {
                if (set.has(name)) set.delete(name); else set.add(name);
                return set.has(name);
            }
            if (force) set.add(name); else set.delete(name);
            return force;
        },
        contains: (name) => set.has(name)
    };
}

function makeEl(attrs = {}, classes = []) {
    const nodes = { ...attrs };
    return {
        classList: makeClassList(classes),
        getAttribute: (name) => (name in nodes ? nodes[name] : null),
        setAttribute: (name, value) => { nodes[name] = String(value); },
        hasAttribute: (name) => name in nodes
    };
}

/** Click whose target bubbles up to `el` through `closest`. */
function clickOn(el) {
    return { target: { closest: (sel) => (sel === '[data-settings-tab]' ? el : null) } };
}

function harness({ tabs = TABS, withBar = true } = {}) {
    const buttons = tabs.map((tab) => makeEl(
        { 'data-settings-tab': tab, 'aria-selected': tab === tabs[0] ? 'true' : 'false' },
        tab === tabs[0] ? ['settings-tab-btn', 'is-active'] : ['settings-tab-btn']
    ));
    const panels = tabs.map((tab) => makeEl(
        { 'data-settings-tab': tab },
        tab === tabs[0] ? ['settings-tab-panel'] : ['settings-tab-panel', 'is-hidden']
    ));
    const listeners = {};
    const bar = {
        querySelectorAll: (sel) => (sel === '[data-settings-tab]' ? buttons : []),
        addEventListener: (type, fn) => { listeners[type] = fn; }
    };
    const root = {
        querySelector: (sel) => (sel === '.settings-tab-bar' && withBar ? bar : null),
        querySelectorAll: (sel) => (sel === '.settings-tab-panel' ? panels : [])
    };
    initSettingsTabs(root);
    return { buttons, panels, listeners };
}

function assertActive({ buttons, panels }, activeTab) {
    for (const [i, tab] of TABS.entries()) {
        const on = tab === activeTab;
        assert.equal(buttons[i].classList.contains('is-active'), on, `${tab} button active`);
        assert.equal(buttons[i].getAttribute('aria-selected'), on ? 'true' : 'false', `${tab} aria-selected`);
        assert.equal(panels[i].classList.contains('is-hidden'), !on, `${tab} panel hidden`);
    }
}

test('first tab is active and the other panels start hidden', () => {
    assertActive(harness(), 'appearance');
});

test('clicking a tab button switches the active button and panel', () => {
    const dom = harness();
    dom.listeners.click(clickOn(dom.buttons[2]));
    assertActive(dom, 'about');
    dom.listeners.click(clickOn(dom.buttons[1]));
    assertActive(dom, 'preferences');
    dom.listeners.click(clickOn(dom.buttons[0]));
    assertActive(dom, 'appearance');
});

test('clicks outside the tab buttons are ignored', () => {
    const dom = harness();
    dom.listeners.click(clickOn(dom.buttons[1]));
    assertActive(dom, 'preferences');

    // Target without a matching ancestor.
    dom.listeners.click({ target: { closest: () => null } });
    assertActive(dom, 'preferences');

    // A node that bubbles up to something without the data attribute.
    dom.listeners.click({ target: { closest: () => makeEl() } });
    assertActive(dom, 'preferences');

    // A bare event target that cannot resolve ancestors at all.
    dom.listeners.click({ target: null });
    assertActive(dom, 'preferences');
});

test('initSettingsTabs tolerates a missing tab bar or a detached root', () => {
    assert.doesNotThrow(() => initSettingsTabs(null));
    assert.doesNotThrow(() => initSettingsTabs(undefined));
    assert.doesNotThrow(() => initSettingsTabs({}));
    assert.doesNotThrow(() => harness({ withBar: false }));
    assert.doesNotThrow(() => harness({ tabs: [] }));
});
