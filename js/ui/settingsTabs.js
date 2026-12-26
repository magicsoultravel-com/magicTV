/** Settings panel tab navigation — Appearance / Preferences / About tabs. */

export function initSettingsTabs(root = (typeof document !== 'undefined' ? document : null)) {
    if (typeof root?.querySelector !== 'function') return;
    const bar = root.querySelector('.settings-tab-bar');
    if (!bar) return;

    const buttons = Array.from(bar.querySelectorAll('[data-settings-tab]'));
    const panels = Array.from(root.querySelectorAll('.settings-tab-panel'));

    const activate = (tab) => {
        buttons.forEach((btn) => {
            const isActive = btn.getAttribute('data-settings-tab') === tab;
            btn.classList.toggle('is-active', isActive);
            btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
        });
        panels.forEach((panel) => {
            const isActive = panel.getAttribute('data-settings-tab') === tab;
            panel.classList.toggle('is-hidden', !isActive);
        });
    };

    bar.addEventListener('click', (event) => {
        const target = event.target;
        if (!target || typeof target.closest !== 'function') return;
        const btn = target.closest('[data-settings-tab]');
        if (!btn || !btn.hasAttribute('data-settings-tab')) return;
        activate(btn.getAttribute('data-settings-tab'));
    });

    if (buttons.length > 0) {
        activate(buttons[0].getAttribute('data-settings-tab'));
    }
}
