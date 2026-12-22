import { TvProviderRegistry } from '../tvProviders/registry.js';
import { countryFlagEmoji, escapeHtml, debounce, el, els } from '../tvUtils.js';
import { showAppToast } from '../ui/toast.js';
import { Appearance } from '../ui/appearance.js';
import { ChannelGrid } from '../ui/channelGrid.js';
import { HiddenChannels } from '../storage/hiddenChannels.js';
import { ListSort, compareCountries, getSortPrefs, getCategoryFilterValue, setCategoryNameMap, sortChannelList } from '../ui/listSort.js';
import { marqueeInnerHtml } from '../ui/marquee.js';
import { RadioBrowseView } from './radioBrowseView.js';

const PAGE_SIZE = 60;

let deps = {
    appState: null,
    stampRefreshView: () => {},
    currentFilter: () => '',
    runBrowseTransition: (mutate) => {
        mutate?.();
        return Promise.resolve();
    },
    syncChrome: () => {}
};

let scrollLoadingBound = false;

function catalogStatusHtml(text, { error = false } = {}) {
    const cls = error ? 'catalog-status catalog-status--error' : 'catalog-status';
    return `<div class="${cls}" role="status"><p class="catalog-status__text">${escapeHtml(text)}</p></div>`;
}

function browsePanelNeedsMore() {
    const appState = deps.appState;
    const panel = el('browse-panel');
    if (!panel || !appState.browseHasMore || appState.browseLoading) return false;
    return panel.scrollTop + panel.clientHeight >= panel.scrollHeight - 20;
}

function scheduleBrowseFillCheck() {
    if (typeof requestAnimationFrame !== 'function') {
        if (browsePanelNeedsMore()) BrowseView.loadMoreChannels();
        return;
    }
    requestAnimationFrame(() => {
        if (browsePanelNeedsMore()) BrowseView.loadMoreChannels();
    });
}

function setupScrollLoading() {
    if (scrollLoadingBound) return;
    const panel = el('browse-panel');
    if (!panel) return;
    scrollLoadingBound = true;

    let ticking = false;
    function handleScroll() {
        if (ticking) return;
        ticking = true;
        requestAnimationFrame(() => {
            if (browsePanelNeedsMore()) BrowseView.loadMoreChannels();
            ticking = false;
        });
    }

    panel.addEventListener('scroll', handleScroll, { passive: true });
}

export const BrowseView = {
    init({ appState, stampRefreshView, currentFilter, runBrowseTransition, syncChrome }) {
        deps = {
            appState,
            stampRefreshView,
            currentFilter,
            runBrowseTransition: typeof runBrowseTransition === 'function'
                ? runBrowseTransition
                : deps.runBrowseTransition,
            syncChrome: typeof syncChrome === 'function' ? syncChrome : deps.syncChrome
        };
    },

    bind() {
        const search = el('search-countries');
        if (search) {
            search.setAttribute('placeholder', 'Filter');
            search.addEventListener('input', debounce((e) => {
                this.applyFilter(e.target.value.toLowerCase());
            }, 200));
        }
    },

    applyFilter(q) {
        const appState = deps.appState;
        if (appState.catalogMode === 'radio') {
            RadioBrowseView.applyFilter(q);
            return;
        }
        if (appState.activeTab === 'browse') {
            if (appState.browseCountry === null) {
                appState.countryFilter = q;
                this.renderCountries();
            } else {
                this.startChannelSearch(q);
            }
        } else if (appState.activeTab === 'favorites') {
            appState.favFilter = q;
            ChannelGrid.renderFavorites();
        } else if (appState.activeTab === 'recents') {
            appState.recentsFilter = q;
            ChannelGrid.renderRecents();
        }
    },

    /**
     * Load the country grid. `refresh: true` forces a network reload of the
     * catalog (header refresh button on the countries level). Resolves true
     * when fresh data was applied, false when a requested refresh failed — in
     * that case the previous country tiles stay on screen untouched.
     */
    async refreshCountries({ refresh = false } = {}) {
        const appState = deps.appState;
        const container = el('countries-container');
        const previousStamp = TvProviderRegistry.getLastRefreshed();
        if (refresh && container) container.classList.add('is-refreshing');
        let ok = true;
        try {
            const countries = await TvProviderRegistry.getCountries({ refresh });
            // A failed network load keeps serving the old catalog without
            // bumping lastRefreshed — treat that as a failed refresh.
            if (refresh && TvProviderRegistry.getLastRefreshed() === previousStamp) {
                ok = false;
                showAppToast('Refresh failed — check your connection');
            } else {
                appState.countries = countries;
                setCategoryNameMap(TvProviderRegistry.getCategoryNameMap());
                deps.stampRefreshView('browseCountries', TvProviderRegistry.getLastRefreshed());
            }
        } catch (err) {
            ok = false;
            console.error('Failed to load countries:', err);
            showAppToast(refresh
                ? 'Refresh failed — check your connection'
                : 'Countries unavailable — check your connection');
        } finally {
            if (container) container.classList.remove('is-refreshing');
        }
        ListSort.syncCategoryFilterControls();
        if (ok || !refresh) this.renderCountries();
        return ok;
    },

    renderCountries() {
        const appState = deps.appState;
        const container = el('countries-container');
        if (!container) return;
        const { sortBy, sortDir } = getSortPrefs(appState);
        const list = (appState.countries || [])
            .filter(c => c && c.name && c.name.toLowerCase().includes(appState.countryFilter))
            .slice()
            .sort((a, b) => compareCountries(a, b, sortBy || 'stations', sortDir || 'desc'));
        container.innerHTML = list.map(c => `
        <div class="country-tile" data-country="${escapeHtml(c.iso_3166_1 || '')}" role="button" tabindex="0">
            <div class="country-tile__icon">${countryFlagEmoji(c.iso_3166_1)}</div>
            <div class="country-tile__body">
                <h3 class="country-tile__name">${marqueeInnerHtml(c.name)}</h3>
                <div class="country-tile__count">${c.stationcount || 0} channels</div>
            </div>
        </div>
    `).join('') || '<div class="empty-state"><p class="empty-state__text">No countries found</p></div>';

        container.querySelectorAll('.country-tile').forEach(tile => {
            const open = () => this.browseCountry(tile.dataset.country);
            tile.addEventListener('click', open);
            tile.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); open(); }
            });
        });
        Appearance.applyToTiles(container);
    },

    async browseCountry(countryCode) {
        const appState = deps.appState;
        appState.browseGeneration += 1;
        appState.browseLoading = false;
        appState.browseCountry = countryCode;
        appState.browseChannels = [];
        appState.browseOffset = 0;
        appState.browseHasMore = true;
        appState.browseSortDirty = false;
        appState.browseQuery = deps.currentFilter();
        deps.syncChrome?.();

        const browsePanel = el('browse-panel');
        this.saveScroll();
        if (browsePanel) browsePanel.scrollTop = 0;

        await deps.runBrowseTransition(() => {
            const countries = el('countries-container');
            const channels = el('channels-container');
            const backBtn = el('back-btn');
            if (countries) countries.classList.add('is-hidden');
            if (channels) channels.classList.remove('is-hidden');
            if (backBtn) {
                backBtn.classList.remove('is-hidden');
                backBtn.classList.add('is-active', 'is-pink-active');
                els('[data-remote-nav="browse"]').forEach(tab => {
                    tab.classList.add('is-active');
                    tab.classList.remove('is-pink-active');
                });
            }
            if (channels) channels.innerHTML = catalogStatusHtml('Loading channels…');
            ListSort.syncSortControls();
        });

        await this.loadMoreChannels();
        setupScrollLoading();
    },

    async loadMoreChannels(forceRefresh = false) {
        const appState = deps.appState;
        if (appState.browseLoading || !appState.browseHasMore) return;
        const generation = appState.browseGeneration;
        appState.browseLoading = true;
        const { sortBy, sortDir } = getSortPrefs(appState);
        const dirty = !!appState.browseSortDirty;
        if (dirty) appState.browseSortDirty = false;
        const limit = dirty
            ? Math.max(appState.browseChannels.length, PAGE_SIZE) + PAGE_SIZE
            : PAGE_SIZE;
        const offset = dirty ? 0 : appState.browseOffset;
        try {
            const results = await TvProviderRegistry.searchChannels({
                countrycode: appState.browseCountry,
                query: appState.browseQuery,
                category: getCategoryFilterValue(appState),
                offset,
                limit,
                order: sortBy === 'category' ? 'category' : 'name',
                reverse: sortDir === 'desc',
                refresh: forceRefresh
            });
            if (generation !== appState.browseGeneration) return;
            const visible = HiddenChannels.filterVisible(results);
            if (results.length < limit) {
                appState.browseHasMore = false;
            }
            const grid = el('channels-container');
            if (dirty) {
                appState.browseChannels = results;
                appState.browseOffset = results.length;
                ChannelGrid.render(grid, visible, { append: false });
            } else {
                const append = appState.browseOffset > 0;
                appState.browseChannels = appState.browseChannels.concat(results);
                appState.browseOffset += PAGE_SIZE;
                ChannelGrid.render(grid, visible, { append });
            }
            setCategoryNameMap(TvProviderRegistry.getCategoryNameMap());
            ListSort.syncCategoryFilterControls();
        } catch (err) {
            if (generation !== appState.browseGeneration) return;
            if (dirty) appState.browseSortDirty = true;
            console.error('Failed to load channels:', err);
            const grid = el('channels-container');
            if (grid && !appState.browseChannels.length) {
                grid.innerHTML = catalogStatusHtml('Failed to load channels', { error: true });
            }
            showAppToast('Failed to load channels');
        } finally {
            if (generation === appState.browseGeneration) {
                appState.browseLoading = false;
                scheduleBrowseFillCheck();
            }
        }
    },

    /** Restart channel list when filter changes (hard clear + loading state). */
    restartChannelList(query = deps.currentFilter()) {
        this.startChannelSearch(query);
    },

    /**
     * Instant client-side re-sort of the currently loaded browse window (no refetch / morph).
     * A direction flip (asc<->desc) preserves the loaded window as a valid leading slice, so it
     * must NOT schedule the dirty refetch that clears and re-paints the grid. Only a sort-field
     * change (name<->category) changes the leading slice and needs a pagination resync.
     */
    renderBrowseChannels({ dirOnly = false } = {}) {
        const appState = deps.appState;
        if (appState.browseCountry == null) return;
        const { sortBy, sortDir } = getSortPrefs(appState);
        appState.browseChannels = sortChannelList(appState.browseChannels, sortBy, sortDir);
        if (!dirOnly) appState.browseSortDirty = true;
        // reorder falls back to a full render when a listed channel has no tile;
        // hidden channels have no tile, so the list must be filtered first.
        ChannelGrid.reorder(el('channels-container'), HiddenChannels.filterVisible(appState.browseChannels));
    },

    startChannelSearch(query) {
        const appState = deps.appState;
        appState.browseGeneration += 1;
        appState.browseLoading = false;
        appState.browseQuery = query || '';
        appState.browseChannels = [];
        appState.browseOffset = 0;
        appState.browseHasMore = true;
        appState.browseSortDirty = false;
        const container = el('channels-container');
        if (container) {
            container.innerHTML = catalogStatusHtml(query ? 'Filtering…' : 'Loading channels…');
        }
        this.loadMoreChannels(false);
    },

    async refreshBrowseCountry() {
        const appState = deps.appState;
        appState.browseGeneration += 1;
        appState.browseLoading = false;
        appState.browseChannels = [];
        appState.browseOffset = 0;
        appState.browseHasMore = true;
        appState.browseSortDirty = false;
        const container = el('channels-container');
        if (container) {
            container.innerHTML = catalogStatusHtml('Loading channels…');
        }
        await this.loadMoreChannels(true);
    },

    saveScroll() {
        const appState = deps.appState;
        const panel = el('browse-panel');
        if (!panel) return;
        if (appState.browseCountry !== null) {
            appState.scrollBrowseChannels = panel.scrollTop;
        } else {
            appState.scrollBrowseCountries = panel.scrollTop;
        }
    },

    restoreScroll() {
        const appState = deps.appState;
        const panel = el('browse-panel');
        if (!panel) return;
        const scroll = appState.browseCountry !== null
            ? appState.scrollBrowseChannels
            : appState.scrollBrowseCountries;
        if (Number.isFinite(scroll) && scroll > 0) {
            panel.scrollTop = scroll;
        }
    },

    restoreView() {
        const appState = deps.appState;
        const countries = el('countries-container');
        const channels = el('channels-container');
        const search = el('search-countries');
        const backBtn = el('back-btn');

        if (appState.browseCountry !== null) {
            if (countries) countries.classList.add('is-hidden');
            if (channels) channels.classList.remove('is-hidden');
            if (search && appState.browseQuery) search.value = appState.browseQuery;
            if (backBtn) {
                backBtn.classList.remove('is-hidden');
                backBtn.classList.add('is-active', 'is-pink-active');
                backBtn.dataset.tab = 'back-to-countries';
            }
            const grid = channels;
            if (appState.browseChannels.length > 0 && grid) {
                const visible = HiddenChannels.filterVisible(appState.browseChannels);
                ChannelGrid.render(grid, visible, { append: false });
                setupScrollLoading();
                this.restoreScroll();
                // browseChannels now holds hidden rows too, so a page can under-fill
                // (or be entirely hidden) — top up instead of stranding "No channels".
                scheduleBrowseFillCheck();
            } else {
                this.loadMoreChannels();
            }
        } else {
            if (countries) countries.classList.remove('is-hidden');
            if (channels) channels.classList.add('is-hidden');
            if (search && appState.countryFilter) search.value = appState.countryFilter;
            if (backBtn) {
                backBtn.classList.add('is-hidden');
                backBtn.classList.remove('is-active', 'is-pink-active');
            }
            const hasTiles = countries?.querySelector('.country-tile');
            if (!hasTiles) {
                this.renderCountries();
            } else {
                Appearance.applyToTiles(countries);
            }
            this.restoreScroll();
        }
        ListSort.syncSortControls();
        deps.syncChrome?.();
    },

    showCountriesView() {
        const appState = deps.appState;
        this.saveScroll();
        void deps.runBrowseTransition(() => {
            appState.browseCountry = null;
            appState.countryFilter = deps.currentFilter();
            deps.syncChrome?.();
            const countries = el('countries-container');
            const channels = el('channels-container');
            const backBtn = el('back-btn');
            if (countries) countries.classList.remove('is-hidden');
            if (channels) channels.classList.add('is-hidden');
            if (backBtn) {
                backBtn.classList.add('is-hidden');
                backBtn.classList.remove('is-active', 'is-pink-active');
            }
            els('[data-remote-nav="browse"]').forEach(tab => tab.classList.add('is-active'));
            ListSort.syncSortControls();
            this.renderCountries();
            this.restoreScroll();
        });
    }
};
