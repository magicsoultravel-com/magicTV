/**
 * XMLTV programme helpers — date resolution, day windows, now/next and
 * display formatting. Feed parsing lives with the feed providers.
 */

/** @typedef {{ channelId: string, title: string, start: number, stop: number, desc?: string }} Programme */

/**
 * Parse XMLTV datetime: "20250822120000 +0000" or "20250822120000".
 * @param {string} raw
 * @returns {number}
 */
export function parseXmltvDate(raw) {
    if (!raw || typeof raw !== 'string') return NaN;
    const m = raw.trim().match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(?:\s*([+-]\d{4}))?/);
    if (!m) return NaN;
    const [, y, mo, d, h, mi, s, tz = '+0000'] = m;
    const sign = tz[0] === '-' ? -1 : 1;
    const tzH = parseInt(tz.slice(1, 3), 10);
    const tzM = parseInt(tz.slice(3, 5), 10);
    const offsetMs = sign * (tzH * 60 + tzM) * 60 * 1000;
    const utc = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s) - offsetMs;
    return utc;
}

/**
 * Local calendar day bounds [startMs, endMs).
 * @param {number} [refMs]
 * @param {number} [dayOffset] 0 = today, 1 = tomorrow
 */
export function localDayBounds(refMs = Date.now(), dayOffset = 0) {
    const d = new Date(refMs);
    d.setHours(0, 0, 0, 0);
    d.setDate(d.getDate() + dayOffset);
    const start = d.getTime();
    return { start, end: start + 24 * 60 * 60 * 1000 };
}

/**
 * Programmes overlapping [dayStart, dayEnd).
 * @param {Programme[]} programmes
 * @param {number} dayStart
 * @param {number} dayEnd
 */
export function programmesForDay(programmes, dayStart, dayEnd) {
    if (!Array.isArray(programmes)) return [];
    return programmes.filter((p) => p.stop > dayStart && p.start < dayEnd);
}

/**
 * @param {Programme[]} programmes
 * @param {number} [nowMs]
 */
export function pickNowNext(programmes, nowMs = Date.now()) {
    const sorted = [...(programmes || [])].sort((a, b) => a.start - b.start);
    let current = null;
    let next = null;
    for (const p of sorted) {
        if (p.start <= nowMs && p.stop > nowMs) current = p;
        else if (p.start > nowMs && !next) {
            next = p;
            break;
        }
    }
    if (!next) {
        next = sorted.find((p) => p.start > nowMs) || null;
    }
    return { current, next };
}

/**
 * @param {number} ms
 * @param {Intl.DateTimeFormatOptions} [opts]
 */
export function formatProgrammeTime(ms, opts = { hour: '2-digit', minute: '2-digit' }) {
    if (!Number.isFinite(ms)) return '—';
    return new Date(ms).toLocaleTimeString(undefined, opts);
}
