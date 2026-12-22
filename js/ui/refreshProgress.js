/**
 * Floating refresh progress pill (bottom-right toast stack).
 *
 * Long catalog reloads download ~12 MB, so a short-lived toast is not enough
 * feedback. This pill stays until the refresh finishes and renders a real
 * progress bar + percentage using the provider's byte-based progress events.
 */

function canUseDom() {
    return typeof document !== 'undefined' && typeof document.createElement === 'function';
}

/**
 * @param {string} [initialLabel] shown before the first progress event arrives
 * @returns {{ update: (progress?: { label?: string, fraction?: number }) => void, finish: () => void }}
 */
export function startRefreshProgress(initialLabel = 'Refreshing catalog') {
    if (!canUseDom()) {
        return { update() {}, finish() {} };
    }

    const pill = document.createElement('div');
    pill.className = 'refresh-progress';
    pill.setAttribute('role', 'status');
    pill.setAttribute('aria-live', 'polite');

    const label = document.createElement('span');
    label.className = 'refresh-progress__label';
    const track = document.createElement('div');
    track.className = 'refresh-progress__track';
    const bar = document.createElement('div');
    bar.className = 'refresh-progress__bar';
    track.appendChild(bar);
    pill.appendChild(label);
    pill.appendChild(track);

    const container = document.getElementById('toast-container');
    (container || document.body).appendChild(pill);

    let currentLabel = String(initialLabel || 'Refreshing').replace(/…$/, '');
    let fraction = 0;
    let finished = false;

    function render() {
        const pct = Math.round(Math.max(0, Math.min(1, fraction)) * 100);
        label.textContent = `${currentLabel}… ${pct}%`;
        bar.style.width = `${pct}%`;
    }
    render();
    if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => pill.classList.add('is-visible'));
    } else {
        pill.classList.add('is-visible');
    }

    return {
        update(progress = {}) {
            if (finished) return;
            const nextLabel = progress?.label;
            if (typeof nextLabel === 'string' && nextLabel) {
                currentLabel = nextLabel;
            }
            const nextFraction = Number(progress?.fraction);
            if (Number.isFinite(nextFraction)) {
                // Never let the bar move backwards on out-of-order updates.
                fraction = Math.max(fraction, Math.min(1, nextFraction));
            }
            render();
        },
        finish() {
            if (finished) return;
            finished = true;
            pill.classList.remove('is-visible');
            const remove = () => pill.remove();
            if (typeof window !== 'undefined' && typeof window.setTimeout === 'function') {
                window.setTimeout(remove, 200);
            } else {
                remove();
            }
        }
    };
}
