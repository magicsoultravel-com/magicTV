/** magicTV - Neon-styled TV streaming browser (composition root) */
import { TvPlayer } from './tvPlayer.js';
import { TvProviderRegistry } from './tvProviders/registry.js';
import { channelKey, parseChannelKey } from './tvProviders/channelShape.js';
import { setCatalogProgressListener } from './tvProviders/iptvOrgTv.js';
import { el, els } from './tvUtils.js';
import { showAppToast } from './ui/toast.js';
import { startRefreshProgress } from './ui/refreshProgress.js';
import { TvPip } from './tvPip.js';
import { TileFrames } from './tileFrames.js';
import { SettingsStore } from './storage/settingsStore.js';
import { ChannelGrid, getFavoritesMosaicQueue } from './ui/channelGrid.js';
import { FavoritesFolders } from './ui/favoritesFolders.js';
import { BrowseView } from './browse/browseView.js';
import { RadioBrowseView } from './browse/radioBrowseView.js';
import { Appearance } from './ui/appearance.js';
import { PlayerChrome } from './ui/playerChrome.js';
import { MultiView } from './multiView.js';
import { SLOT_IDS, MAX_MOSAIC_SLOTS, slotIsOccupied } from './mosaic/constants.js';
import { parseDeepLink, resolveDeepLinkChannel, chooseSharedPlayTarget } from './share/shareChannel.js';
import { TvClock } from './ui/tvClock.js';
import { RemoteModule } from './ui/remoteModule.js';
import { RadioModule } from './ui/radioModule.js';
import { RadioPlayer } from './radio/radioPlayer.js';
import { RadioBridge } from './radio/radioBridge.js';
import { RemotePanel, syncRemoteNav, syncRemoteChannelBar } from './ui/remotePanel.js';
import { RemoteExternalPopout } from './ui/remoteExternalPopout.js';
import { HiddenChannelsSettings } from './ui/hiddenChannelsSettings.js';
import { VisitedChannelsSettings } from './ui/visitedChannelsSettings.js';
import { GuidePanel } from './ui/guidePanel.js';
import { WingPanel } from './ui/wingPanel.js';
import { isSplit } from './ui/moduleLayout.js';
import { BROWSER_TABS, isBrowserCatalogTab } from './ui/catalogModeEntry.js';
import { warmGuideIndex } from './epg/epgService.js';

import { ACTION_ICONS, CARD_ICONS } from './ui/icons.js';
import { ListSort, setCategoryNameMap } from './ui/listSort.js';
import { ChanBindPicker } from './ui/chanBindPicker.js';
import { applyCatalogFilterInput } from './ui/catalogFilterState.js';
import {
    openCatalogToolPopout,
    closeAllCatalogToolPopouts,
    isCatalogToolPopoutEventTarget
} from './ui/catalogToolPopouts.js';
import { loadPlayerState, DEFAULT_SORT_BY, DEFAULT_SORT_DIR, DEFAULT_CATEGORY_FILTER } from './storage/playerState.js';
import {
    fillViewTransitionSelect,
    resolveViewTransition,
    runCatalogPanelTransition
} from './ui/viewTransitions.js';
import { primeBootScreen, revealBootScreen, fadeOutBootCover, revealAppBehind } from './ui/bootScreen.js';
import { ResumeSessionModal, collectSessionTiles } from './ui/resumeSessionModal.js';
import { initHeaderCollapse } from './ui/headerCollapse.js';
import { initSettingsTabs } from './ui/settingsTabs.js';
import { UserDataSettings } from './ui/userDataSettings.js';
import { migratePersistedState } from './storage/stateMigration.js';
import {
    currentAppRole, initDisplayLink, initRemoteLink, wakeRemoteLink,
    setDisplayAppVersion, setRemoteEndpoint
} from './remoteLink.js';

let appState = {
    countries: [],
    browseCountry: null,
    browseChannels: [],
    browseOffset: 0,
    browseHasMore: false,
    browseLoading: false,
    browseGeneration: 0,
    browseSortDirty: false,
    activeTab: 'remote',
    catalogMode: 'tv',
    countryFilter: '',
    browseQuery: '',
    favFilter: '',
    recentsFilter: '',
    favoritesList: [],
    recentsList: [],
    favoritesFolderId: null,
    lastBrowserTab: 'browse',
    scrollBrowseCountries: 0,
    scrollBrowseChannels: 0,
    scrollFavorites: 0,
    scrollRecents: 0,
    lastKey: null,
    lastName: '',
    lastCountry: '',
    sortBy: { ...DEFAULT_SORT_BY },
    sortDir: { ...DEFAULT_SORT_DIR },
    categoryFilter: { ...DEFAULT_CATEGORY_FILTER },
    // Per-navigation refresh stamps used by live tile refresh.
    // Keys: browseCountries | browse:<iso> | favorites | recents | settings
    lastRefreshedByView: Object.create(null)
};

function currentFilter() {
    const search = el('search-countries');
    return search ? (search.value || '').toLowerCase() : '';
}

function currentRefreshKey() {
    const tab = appState.activeTab;
    if (tab === 'browse') {
        return appState.browseCountry == null
            ? 'browseCountries'
            : `browse:${appState.browseCountry}`;
    }
    return tab;
}

function stampRefreshView(key, ts = Date.now()) {
    if (!key || !ts) return;
    appState.lastRefreshedByView[key] = ts;
}

function activeChannelGrid() {
    const tab = appState.activeTab;
    if (tab === 'browse' && appState.browseCountry != null) return el('channels-container');
    if (tab === 'favorites') return el('favorites-grid');
    if (tab === 'recents') return el('recents-grid');
    return null;
}

function startPlayback(channel) {
    if (appState.catalogMode === 'radio') setCatalogMode('tv');
    TileFrames.setPlaybackBusy(true);
    const slotId = MultiView.statusSlotId || 'center';
    MultiView.playOnSlot(slotId, channel)
        .catch((e) => {
            const blocked = e?.name === 'NotAllowedError'
                || String(e?.message || '').toLowerCase().includes('not allowed');
            if (!blocked) showAppToast('Stream unavailable');
        })
        .finally(() => {
            // Clear busy from the slot that started playback — not live focus
            // (user may have switched screens while this load was in flight).
            const player = slotId === 'center'
                ? MultiView.getPrimary?.()
                : MultiView.ensurePlayer?.(slotId);
            if (!player?.playing) TileFrames.setPlaybackBusy(false);
        });
}

/**
 * Handle a shared magicTV deep link (/?ch=<channelKey>&name=…&country=…).
 * Resolves the channel via the active provider, then plays it on a TV screen:
 *   - first free slot in fill order (→ 'center' = a single, clean TV for
 *     recipients with nothing running), or
 *   - the last (most-recently focused) screen when every slot is occupied.
 * Routes through playOnSlot so recents/persistence behave like a normal play.
 * @returns {Promise<boolean>} true if a shared channel was requested (played or failed).
 */
async function playSharedDeepLink() {
    const shared = parseDeepLink();
    if (!shared) return false;
    const channel = await resolveDeepLinkChannel(shared);
    if (!channel) {
        showAppToast('Shared channel not found');
        return true;
    }
    const occupied = SLOT_IDS.filter((id) => slotIsOccupied(
        MultiView.slots?.[id]?.player?.channel,
        MultiView.rememberedSlotKeys?.[id]
    ));
    const target = chooseSharedPlayTarget(occupied, {
        max: MultiView.getMaxMosaicSlots?.() ?? MAX_MOSAIC_SLOTS,
        fallback: MultiView.statusSlotId || 'center'
    });
    TileFrames.setPlaybackBusy(true);
    await MultiView.playOnSlot(target, channel).catch(() => {});
    TileFrames.setPlaybackBusy(false);
    return true;
}

function loadLocalState() {
    const meta = SettingsStore.loadLastChannelMeta();
    appState.lastKey = meta.lastKey;
    appState.lastName = meta.lastName;
    appState.lastCountry = meta.lastCountry;
    try {
        const player = loadPlayerState();
        appState.sortBy = { ...DEFAULT_SORT_BY, ...(player.sortBy || {}) };
        appState.sortDir = { ...DEFAULT_SORT_DIR, ...(player.sortDir || {}) };
        appState.categoryFilter = {
            ...DEFAULT_CATEGORY_FILTER,
            ...(player.categoryFilter || {})
        };
    } catch {
        appState.sortBy = { ...DEFAULT_SORT_BY };
        appState.sortDir = { ...DEFAULT_SORT_DIR };
        appState.categoryFilter = { ...DEFAULT_CATEGORY_FILTER };
    }
}

function handleSortChanged(context, opts = {}) {
    if (appState.catalogMode === 'radio') {
        RadioBrowseView.onSortChanged(context, opts);
        return;
    }
    if (context === 'countries') {
        BrowseView.renderCountries();
    } else if (context === 'channels') {
        BrowseView.renderBrowseChannels(opts);
    } else if (context === 'favorites') {
        ChannelGrid.renderFavorites();
    } else if (context === 'recents') {
        ChannelGrid.renderRecents();
    }
}

function handleCategoryFilterChanged(context) {
    if (appState.catalogMode === 'radio') {
        RadioBrowseView.onCategoryFilterChanged?.(context);
        return;
    }
    if (context === 'channels') {
        BrowseView.restartChannelList();
    } else if (context === 'favorites') {
        ChannelGrid.renderFavorites();
    } else if (context === 'recents') {
        ChannelGrid.renderRecents();
    }
}

async function restoreLastChannelMeta() {
    try {
        const meta = SettingsStore.loadLastChannelMeta();
        if (!meta.lastKey) return;
        appState.lastKey = meta.lastKey;
        appState.lastName = meta.lastName;
        appState.lastCountry = meta.lastCountry;
        const ch = await TvProviderRegistry.getChannel(parseChannelKey(meta.lastKey)).catch(() => null);
        if (!ch) return;
        TvPlayer.channel = ch;
        appState.lastKey = channelKey(ch);
        appState.lastName = ch.name;
        appState.lastCountry = ch.countrycode || '';
        TvPlayer.emitState();
    } catch { /* ignore */ }
}

function bindBackButton() {
    const back = el('back-btn');
    if (back) {
        back.addEventListener('click', () => {
            if (back.dataset.tab === 'back-to-favorites-root') {
                FavoritesFolders.closeFavoriteFolder();
                if (appState.catalogMode === 'radio') RadioBrowseView.renderFavorites();
                else ChannelGrid.renderFavorites();
                syncCreateFavoriteFolderBtn();
                return;
            }
            if (appState.catalogMode === 'radio') {
                RadioBrowseView.backToCountries();
                return;
            }
            BrowseView.showCountriesView();
        });
    }
}

function bindTabBarPopups() {
    const filterBtn = el('filter-btn');
    const filterInput = el('search-countries');
    const categoryBtn = el('category-btn');
    const categorySelect = el('category-filter');
    const sortBtn = el('sort-btn');
    const sortSelect = el('sort-select');
    const panels = [filterInput, categorySelect, sortSelect];

    const closePopups = () => {
        closeAllCatalogToolPopouts(...panels);
        categoryBtn?.setAttribute('aria-expanded', 'false');
    };

    const togglePopup = (panel, anchorBtn) => {
        const wasOpen = panel?.classList.contains('is-visible');
        closePopups();
        if (!wasOpen) {
            openCatalogToolPopout(panel, anchorBtn);
            if (anchorBtn === categoryBtn) categoryBtn.setAttribute('aria-expanded', 'true');
        }
    };

    document.addEventListener('click', (e) => {
        if (isCatalogToolPopoutEventTarget(e.target)) return;
        closePopups();
    });

    window.addEventListener('resize', closePopups);

    if (filterBtn) {
        filterBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            togglePopup(filterInput, filterBtn);
            if (filterInput?.classList.contains('is-visible')) filterInput.focus();
        });
    }

    if (categoryBtn) {
        categoryBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            togglePopup(categorySelect, categoryBtn);
        });
    }

    categorySelect?.addEventListener('category-menu:close', () => {
        closePopups();
    });

    if (sortBtn) {
        sortBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            togglePopup(sortSelect, sortBtn);
        });
    }
}

function bindTabs() {
    els('#remote-catalog-tools [data-tab], .tv-tab[data-tab]').forEach(tab => {
        tab.addEventListener('click', () => {
            const tabName = tab.dataset.tab;
            // Controls with no data-tab are not tab switches.
            if (!tabName) return;
            if (tabName === 'back-to-countries') {
                if (appState.catalogMode === 'radio') {
                    RadioBrowseView.backToCountries();
                } else {
                    BrowseView.showCountriesView();
                }
                return;
            }
            if (tabName === 'back-to-favorites-root') {
                FavoritesFolders.closeFavoriteFolder();
                ChannelGrid.renderFavorites();
                syncCreateFavoriteFolderBtn();
                return;
            }
            if (tabName === appState.activeTab) return;
            switchTabAnimated(tabName);
        });
    });
}

let screenWipeBusy = false;

function prefersReducedCatalogMotion() {
    return typeof matchMedia === 'function'
        && matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Apply the selected view transition around a browser-catalog panel swap.
 * Targets #browser-shell so remote keypad chrome is not faded.
 */
async function withCatalogViewTransition(mutate, surfaceOverride = null) {
    if (screenWipeBusy) return false;
    const mode = resolveViewTransition(SettingsStore.getCatalogTransition(), 'catalog');
    if (prefersReducedCatalogMotion() || mode === 'instant') {
        mutate();
        return true;
    }

    const surface = surfaceOverride || el('browser-shell') || el('tv-catalog-body');
    screenWipeBusy = true;
    try {
        await runCatalogPanelTransition(surface, mode, mutate);
    } finally {
        screenWipeBusy = false;
    }
    return true;
}

/** View transition scoped to the browse list panel (countries ↔ channels). */
function withBrowseDrillTransition(mutate) {
    return withCatalogViewTransition(mutate, el('browse-panel'));
}


function syncPlayFavoritesMosaicBtn() {
    const btn = el('play-favorites-mosaic-btn');
    if (!btn) return;
    const visible = appState.activeTab === 'favorites' && appState.catalogMode !== 'radio';
    btn.classList.toggle('is-hidden', !visible);
    ChanBindPicker.syncCatalogBindVisibility(visible);
}

function syncCreateFavoriteFolderBtn() {
    const btn = el('create-favorite-folder-btn');
    if (!btn) return;
    const visible = appState.activeTab === 'favorites'
        && !appState.favoritesFolderId;
    btn.classList.toggle('is-hidden', !visible);
}

function syncLibrarySettingsLabels() {
    const radio = appState.catalogMode === 'radio';
    const hiddenTitle = document.querySelector('#hidden-channels-section .settings-section__title');
    const visitedTitle = document.querySelector('#visited-channels-section .settings-section__title');
    const patchTitle = (node, label) => {
        if (!node) return;
        const count = node.querySelector('.settings-section__count');
        const countHtml = count ? count.outerHTML : '';
        const icon = node.querySelector('svg.ui-icon');
        const iconHtml = icon ? icon.outerHTML : '';
        node.innerHTML = `${iconHtml} ${label} ${countHtml}`;
    };
    patchTitle(hiddenTitle, radio ? 'Hidden Stations' : 'Hidden Channels');
    patchTitle(visitedTitle, radio ? 'Visited Stations' : 'Visited Channels');
}

function syncHideOfflineStationsBtn() {
    const btn = el('hide-offline-stations-btn');
    if (!btn) return;
    const visible = appState.catalogMode === 'radio';
    btn.classList.toggle('is-hidden', !visible);
    if (!visible) return;
    const on = RadioPlayer.getHideOfflineStations();
    btn.classList.toggle('is-active', on);
    btn.setAttribute('aria-pressed', String(on));
    btn.title = on ? 'Showing online stations only — click to show offline too' : 'Hide offline stations';
    btn.setAttribute('aria-label', btn.title);
    if (!btn.innerHTML.trim()) {
        btn.innerHTML = on ? CARD_ICONS.tileEyeOff : CARD_ICONS.tileEye;
    } else {
        btn.innerHTML = on ? CARD_ICONS.tileEyeOff : CARD_ICONS.tileEye;
    }
}

function bindHideOfflineStationsBtn() {
    const btn = el('hide-offline-stations-btn');
    if (!btn || btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', () => {
        const next = !RadioPlayer.getHideOfflineStations();
        RadioPlayer.setHideOfflineStations(next);
        syncHideOfflineStationsBtn();
        showAppToast(next ? 'Hiding offline stations' : 'Showing offline stations');
        RadioBrowseView.reloadStations?.();
    });
}

function bindCreateFavoriteFolderBtn() {
    const btn = el('create-favorite-folder-btn');
    if (!btn || btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.innerHTML = CARD_ICONS.folderPlus;
    btn.title = 'New folder';
    btn.setAttribute('aria-label', btn.title);
    btn.addEventListener('click', () => {
        FavoritesFolders.createFavoriteFolder();
        syncCreateFavoriteFolderBtn();
    });
}

const CHANNEL_TABS = ['browse', 'favorites', 'recents'];

function bindRemoteExternalPopoutBtn() {
    const btn = el('remote-external-popout-btn');
    if (!btn || btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.addEventListener('click', () => {
        if (RemoteExternalPopout.isPoppedOut()) {
            RemoteExternalPopout.popIn();
            return;
        }
        if (RemoteExternalPopout.getPopoutWindow()) {
            RemoteExternalPopout.openOrFocus();
            return;
        }
        RemoteExternalPopout.popOut();
    });
}

function syncCatalogLayoutBtn() {
    const btn = el('catalog-layout-btn');
    if (!btn) return;
    const onChannelTabs = appState.activeTab === 'browse'
        || appState.activeTab === 'favorites'
        || appState.activeTab === 'recents';
    btn.classList.toggle('is-hidden', !onChannelTabs);
    const layout = SettingsStore.getCatalogLayout();
    const toList = layout !== 'list';
    btn.innerHTML = toList ? ACTION_ICONS.list : ACTION_ICONS.tiles;
    const label = toList ? 'List view' : 'Tiles view';
    btn.title = label;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('aria-pressed', layout === 'list' ? 'true' : 'false');
}

function bindCatalogLayout() {
    const btn = el('catalog-layout-btn');
    if (!btn || btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';

    btn.addEventListener('click', () => {
        const next = SettingsStore.getCatalogLayout() === 'list' ? 'tiles' : 'list';
        SettingsStore.setCatalogLayout(next);
        Appearance.applyStyles();
        syncCatalogLayoutBtn();
    });
}

/** Browser header quick action — refresh the page the user is on.
 * Visible on TV browse (countries list = global refresh of countries +
 * channel counts; inside a country = refresh that channel list), favorites,
 * recents, and the radio stations level. Restores the deleted `refresh-btn`
 * behavior (9007e54 → removed in 4edc59d), scoped to the new browser module
 * header. */
function isBrowserRefreshableView() {
    if (appState.activeTab === 'favorites') return true;
    if (appState.activeTab === 'recents') return true;
    if (appState.catalogMode === 'radio') {
        return appState.activeTab === 'browse' && RadioBrowseView.getBrowseLevel?.() === 'stations';
    }
    return appState.activeTab === 'browse';
}

function syncBrowserRefreshBtn() {
    const btn = el('browser-refresh-btn');
    if (!btn) return;
    const visible = isBrowserRefreshableView();
    btn.classList.toggle('is-hidden', !visible);
    if (!visible) return;
    if (!btn.innerHTML) btn.innerHTML = ACTION_ICONS.refresh;
    const where = appState.activeTab === 'browse'
        ? (appState.catalogMode === 'radio'
            ? (appState.browseCountry || 'this country')
            : (appState.browseCountry || 'countries'))
        : appState.activeTab;
    const label = `Refresh ${where}`;
    btn.title = label;
    btn.setAttribute('aria-label', label);
}

let browserRefreshInFlight = false;

async function handleBrowserRefresh() {
    if (browserRefreshInFlight) return;
    if (!isBrowserRefreshableView()) return;
    browserRefreshInFlight = true;
    const btn = el('browser-refresh-btn');
    btn?.classList.add('is-loading');
    let progress = null;
    try {
        const tab = appState.activeTab;
        const viewKey = currentRefreshKey();
        if (appState.catalogMode === 'radio') {
            showAppToast('Refreshing…');
            RadioBrowseView.refresh();
            showAppToast('✅ Refreshed');
            return;
        }
        // Every TV refresh reloads the iptv-org catalog (~12 MB) — show real
        // byte progress in a persistent pill instead of a toast that vanishes
        // before the download finishes.
        const previousStamp = TvProviderRegistry.getLastRefreshed();
        progress = startRefreshProgress('Refreshing catalog');
        setCatalogProgressListener(({ fraction, label }) => {
            progress?.update({ fraction, label });
        });

        if (tab === 'browse') {
            if (appState.browseCountry == null) {
                // Countries level = global refresh: reload the catalog and
                // repaint the country tiles + their channel counts. The same
                // download refreshes every country's channel list.
                const ok = await BrowseView.refreshCountries({ refresh: true });
                if (!ok) return; // refreshCountries already showed the error toast
                stampRefreshView('browseCountries', TvProviderRegistry.getLastRefreshed());
            } else {
                await BrowseView.refreshBrowseCountry();
                if (TvProviderRegistry.getLastRefreshed() === previousStamp) {
                    showAppToast('Refresh failed — check your connection');
                    return;
                }
                stampRefreshView(viewKey, TvProviderRegistry.getLastRefreshed());
                const grid = activeChannelGrid();
                if (grid) await TileFrames.refresh(grid, { viewKey });
            }
        } else if (tab === 'favorites') {
            // Nothing stored = no network reload, so no stamp change to check.
            const hadItems = (appState.favoritesList || []).length > 0;
            await ChannelGrid.refreshFavorites(true);
            if (hadItems && TvProviderRegistry.getLastRefreshed() === previousStamp) {
                showAppToast('Refresh failed — check your connection');
                return;
            }
            stampRefreshView('favorites', TvProviderRegistry.getLastRefreshed());
            const grid = activeChannelGrid();
            if (grid) await TileFrames.refresh(grid, { viewKey: 'favorites' });
        } else if (tab === 'recents') {
            const hadItems = (appState.recentsList || []).length > 0;
            await ChannelGrid.refreshRecents(true);
            if (hadItems && TvProviderRegistry.getLastRefreshed() === previousStamp) {
                showAppToast('Refresh failed — check your connection');
                return;
            }
            stampRefreshView('recents', TvProviderRegistry.getLastRefreshed());
            const grid = activeChannelGrid();
            if (grid) await TileFrames.refresh(grid, { viewKey: 'recents' });
        }
        showAppToast('✅ Refreshed');
    } catch {
        showAppToast('Refresh failed — try again');
    } finally {
        setCatalogProgressListener(null);
        progress?.finish();
        browserRefreshInFlight = false;
        btn?.classList.remove('is-loading');
        syncBrowserRefreshBtn();
    }
}

function bindBrowserRefreshBtn() {
    const btn = el('browser-refresh-btn');
    if (!btn || btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.innerHTML = ACTION_ICONS.refresh;
    syncBrowserRefreshBtn();
    btn.addEventListener('click', () => {
        handleBrowserRefresh();
    });
}

function bindPlayFavoritesMosaic() {
    const btn = el('play-favorites-mosaic-btn');
    if (!btn || btn.dataset.bound === '1') return;
    btn.dataset.bound = '1';
    btn.innerHTML = ACTION_ICONS.playMosaic;
    btn.title = 'Play favorites on multiple TVs';
    btn.setAttribute('aria-label', btn.title);

    btn.addEventListener('click', () => {
        // Play from where the user is browsing: folder contents when inside a
        // favorites folder, loose root channels when at the favorites root.
        // getFavoritesMosaicQueue mirrors the grid's display order (text
        // filter + category filter + hidden + sort) and caps at Max TVs.
        const { list, folderName } = getFavoritesMosaicQueue({ fallbackFilter: currentFilter() });
        if (!list.length) {
            showAppToast('No channels to play in this view');
            return;
        }
        MultiView.playChannelsOnMosaic(list)
            .then(() => {
                const where = folderName ? ` from ${folderName}` : '';
                showAppToast(`Playing ${list.length} channel${list.length === 1 ? '' : 's'}${where}`);
            })
            .catch((e) => {
                console.error('play favorites mosaic failed', e);
                showAppToast('Could not play favorites');
            });
    });
}


function syncRemoteTabChrome() {
    const tab = appState.activeTab;
    const isChannelTab = CHANNEL_TABS.includes(tab);
    const showFilters = isChannelTab;
    const catalogTools = el('remote-catalog-tools');
    const body = el('tv-catalog-body');

    if (catalogTools) {
        catalogTools.classList.toggle('is-visible', showFilters);
    }
    if (body) {
        body.classList.toggle('is-remote-view', tab === 'remote');
        body.classList.toggle('is-subview', showFilters);
    }
    syncRemoteNav(tab);
    syncRemoteChannelBar(tab);
    WingPanel.syncForTab(tab);
    RemoteModule.syncCatalogChrome?.(tab);
}

function setCatalogMode(mode, { paint = true } = {}) {
    const next = mode === 'radio' ? 'radio' : 'tv';
    const prev = appState.catalogMode;
    if (prev !== next) {
        appState.favoritesFolderId = null;
    }
    appState.catalogMode = next;
    RadioBrowseView.setMode(appState.catalogMode, { paint });
    syncLibrarySettingsLabels();
    syncHideOfflineStationsBtn();
    ListSort.syncSortControls();
    if (prev === 'radio' && next === 'tv') {
        try {
            setCategoryNameMap(TvProviderRegistry.getCategoryNameMap());
        } catch { /* ignore */ }
        if (isBrowserCatalogTab(appState.activeTab)) {
            if (appState.activeTab === 'browse') BrowseView.restoreView();
            else if (appState.activeTab === 'favorites') ChannelGrid.refreshFavorites();
            else if (appState.activeTab === 'recents') ChannelGrid.refreshRecents();
        }
    }
}

function openRadioCatalog({ tab = 'browse' } = {}) {
    // Paint once via switchTab / openBrowse / refresh — not in setMode.
    setCatalogMode('radio', { paint: false });
    const nextTab = isBrowserCatalogTab(tab) ? tab : 'browse';
    // Reveal first: an open-but-collapsed dock, the mini pad and a hidden split
    // Browser pane all swallow the paint, so the click would look like a no-op.
    RemoteModule.revealCatalog?.({ tab: nextTab });
    ensureBrowserCatalogVisible({ refreshRadio: false });
    if (appState.activeTab !== nextTab) switchTab(nextTab);
    else if (nextTab === 'browse') RadioBrowseView.openBrowse();
    else RadioBrowseView.refresh();
}

/** TV entry points (remote shell, chrome tile, welcome) always force TV catalog. */
function openTvCatalog({ tab = 'browse' } = {}) {
    setCatalogMode('tv', { paint: false });
    const nextTab = isBrowserCatalogTab(tab) ? tab : 'browse';
    if (!RemoteModule.isOpen?.()) {
        RemoteModule.open?.({ tab: nextTab });
        return;
    }
    // Same reveal as Radio Browse: open ≠ visible (collapsed dock, mini pad,
    // hidden split Browser pane).
    RemoteModule.revealCatalog?.({ tab: nextTab });
    ensureBrowserCatalogVisible();
    if (appState.activeTab !== nextTab) {
        switchTab(nextTab);
        return;
    }
    activateTabPanels(nextTab);
    if (nextTab === 'browse') BrowseView.restoreView();
    else if (nextTab === 'favorites') ChannelGrid.refreshFavorites();
    else if (nextTab === 'recents') ChannelGrid.refreshRecents();
}

function switchTabFromRemote(tabName) {
    // Browser-shell nav: keep current catalog mode (radio session stays radio).
    // Leaving browser for Remote keypad resets to TV so the split pane cannot linger.
    if (tabName === 'remote' && appState.catalogMode === 'radio') {
        setCatalogMode('tv');
    }
    switchTabAnimated(tabName);
}

function saveActiveTabScroll() {
    const tab = appState.activeTab;
    const panel = el(`${tab}-panel`);
    if (!panel) return;
    if (tab === 'browse') {
        BrowseView.saveScroll();
    } else if (tab === 'favorites') {
        appState.scrollFavorites = panel.scrollTop;
    } else if (tab === 'recents') {
        appState.scrollRecents = panel.scrollTop;
    }
}

function restoreActiveTabScroll(tabName) {
    const panel = el(`${tabName}-panel`);
    if (!panel) return;
    if (tabName === 'browse') {
        BrowseView.restoreScroll();
    } else if (tabName === 'favorites' && appState.scrollFavorites > 0) {
        panel.scrollTop = appState.scrollFavorites;
    } else if (tabName === 'recents' && appState.scrollRecents > 0) {
        panel.scrollTop = appState.scrollRecents;
    }
}

/** When split, Browser window must show a catalog tab — never leave panels blank. */
function ensureBrowserCatalogVisible({ refreshRadio = true } = {}) {
    if (!isSplit()) return;
    let tab = appState.activeTab;
    if (tab === 'remote' || !BROWSER_TABS.includes(tab)) {
        tab = appState.lastBrowserTab || 'browse';
    }
    if (tab !== appState.activeTab) {
        switchTab(tab);
        return;
    }
    activateTabPanels(tab);
    if (appState.catalogMode === 'radio') {
        if (refreshRadio) RadioBrowseView.refresh();
        return;
    }
    if (tab === 'browse') {
        BrowseView.restoreView();
    } else if (tab === 'favorites') {
        const grid = el('favorites-grid');
        if (!grid?.querySelector('.channel-tile')) ChannelGrid.refreshFavorites();
        else ChannelGrid.syncPlayingTiles();
    } else if (tab === 'recents') {
        const grid = el('recents-grid');
        if (!grid?.querySelector('.channel-tile')) ChannelGrid.refreshRecents();
        else ChannelGrid.syncPlayingTiles();
    }
}

function activateTabPanels(tabName) {
    els('.tv-panel').forEach((panel) => panel.classList.remove('is-active'));
    el(`${tabName}-panel`)?.classList.add('is-active');
}

function switchTab(tabName) {
    if (BROWSER_TABS.includes(appState.activeTab) && tabName !== appState.activeTab) {
        saveActiveTabScroll();
    }
    appState.activeTab = tabName;
    if (BROWSER_TABS.includes(tabName)) {
        appState.lastBrowserTab = tabName;
    }

    // Remote is the door: when split, browser tabs focus the Browser window.
    if (BROWSER_TABS.includes(tabName) && RemoteModule.isOpen?.() && isSplit()) {
        RemoteModule.focusBrowserWindow?.();
    }

    activateTabPanels(tabName);

    // Radio paints once in the catalogMode === 'radio' branch below — do not refresh here.

    const backBtn = el('back-btn');
    if (backBtn) {
        if (appState.catalogMode === 'radio') {
            if (tabName === 'browse' && RadioBrowseView.getBrowseLevel?.() === 'stations') {
                backBtn.classList.remove('is-hidden');
                backBtn.classList.add('is-active', 'is-pink-active');
                backBtn.dataset.tab = 'back-to-countries';
            } else {
                backBtn.classList.add('is-hidden');
                backBtn.classList.remove('is-active', 'is-pink-active');
                backBtn.dataset.tab = 'back-to-countries';
            }
        } else if (appState.browseCountry !== null && tabName === 'browse') {
            backBtn.classList.remove('is-hidden');
            backBtn.classList.add('is-active', 'is-pink-active');
            backBtn.dataset.tab = 'back-to-countries';
        } else if (tabName === 'favorites') {
            FavoritesFolders.syncBackButton();
        } else {
            backBtn.classList.add('is-hidden');
            backBtn.classList.remove('is-active', 'is-pink-active');
            backBtn.dataset.tab = 'back-to-countries';
        }
    }

    syncRemoteTabChrome();
    ListSort.syncSortControls();
    if (appState.catalogMode === 'radio') {
        if (tabName === 'favorites') {
            applyCatalogFilterInput(el('search-countries'), 'favorites', appState);
            RadioBrowseView.renderFavorites();
            restoreActiveTabScroll('favorites');
        } else if (tabName === 'recents') {
            applyCatalogFilterInput(el('search-countries'), 'recents', appState);
            RadioBrowseView.renderRecents();
            restoreActiveTabScroll('recents');
        } else if (tabName === 'browse') {
            RadioBrowseView.refresh();
        } else if (tabName === 'settings') {
            Appearance.refreshWatchStats();
            Appearance.updateStorageStats();
            HiddenChannelsSettings.refresh();
            VisitedChannelsSettings.refresh();
        }
    } else if (tabName === 'favorites') {
        applyCatalogFilterInput(el('search-countries'), 'favorites', appState);
        const favGrid = el('favorites-grid');
        if (!favGrid?.querySelector('.channel-tile')) ChannelGrid.refreshFavorites();
        else ChannelGrid.syncPlayingTiles();
        restoreActiveTabScroll('favorites');
    } else if (tabName === 'recents') {
        applyCatalogFilterInput(el('search-countries'), 'recents', appState);
        const recentGrid = el('recents-grid');
        if (!recentGrid?.querySelector('.channel-tile')) ChannelGrid.refreshRecents();
        else ChannelGrid.syncPlayingTiles();
        restoreActiveTabScroll('recents');
    } else if (tabName === 'browse') {
        BrowseView.restoreView();
    } else if (tabName === 'settings') {
        Appearance.refreshWatchStats();
        Appearance.updateStorageStats();
        HiddenChannelsSettings.refresh();
        VisitedChannelsSettings.refresh();
    }
    syncPlayFavoritesMosaicBtn();
    syncCreateFavoriteFolderBtn();
    syncCatalogLayoutBtn();
    syncBrowserRefreshBtn();
    RemoteExternalPopout.syncBtn();
    RemoteModule.syncSplitChromeButtons?.();
    RemotePanel.syncRemotePanel();
}

/**
 * User-facing nav among browser catalog tabs — runs View transition when applicable.
 * Navigating to/from remote (or same tab) stays instant.
 */
function switchTabAnimated(tabName) {
    if (!tabName || tabName === appState.activeTab) return;
    const fromBrowser = BROWSER_TABS.includes(appState.activeTab);
    const toBrowser = BROWSER_TABS.includes(tabName);
    if (fromBrowser && toBrowser) {
        withCatalogViewTransition(() => switchTab(tabName));
        return;
    }
    switchTab(tabName);
}

export { switchTab, ensureBrowserCatalogVisible, openTvCatalog, openRadioCatalog };

/**
 * Apply a welcome-screen shortcut after restoreOpenIfNeeded so it is not
 * overwritten by the default "remote" tab restore.
 */
async function applyResumeWelcomeShortcut() {
    const intent = ResumeSessionModal.takePendingShortcut?.();
    if (!intent) return;

    try {
        if (intent.kind === 'tab' && intent.tab) {
            if (isBrowserCatalogTab(intent.tab)) {
                openTvCatalog({ tab: intent.tab });
                if (isSplit()) RemoteModule.focusBrowserWindow?.();
                return;
            }
            if (RemoteModule.isOpen?.()) {
                switchTab(intent.tab);
            } else {
                RemoteModule.open({ tab: intent.tab, focusClose: false });
            }
            return;
        }

        if (intent.kind === 'action' && intent.action === 'guide-toggle') {
            // Open the guide section directly (do not toggle closed if already visible).
            GuidePanel.setVisible(true);
            return;
        }

        if (intent.kind === 'action' && intent.action) {
            await RemotePanel.handleRemoteAction(intent.action);
        }
    } catch {
        /* destination errors are surfaced by remote/player UI */
    }
}

function bindViewTransitionSelect() {
    const select = el('catalog-transition-select');
    if (!select || select.dataset.bound === '1') return;
    select.dataset.bound = '1';
    fillViewTransitionSelect(select, SettingsStore.getCatalogTransition());
    select.addEventListener('change', () => {
        const next = SettingsStore.setCatalogTransition(select.value);
        select.value = next;
        showAppToast(`View transition: ${next.charAt(0).toUpperCase()}${next.slice(1)}`);
    });
}

async function init() {
    // Android shells (docs/ANDROID_REMOTE.md): ?role=display = TV screen,
    // ?role=remote = phone remote. No role = standalone web app, unchanged.
    const appRole = currentAppRole();
    if (appRole) {
        document.body?.classList.add(`role-${appRole}`);
        document.documentElement?.classList.add(`role-${appRole}`);
        if (appRole === 'display') initDisplayLink({ appVersion: 'web' });
        if (appRole === 'remote') initRemoteLink();
        // Native shells push their runtime facts (APK version, discovered TV
        // endpoint) through these hooks; harmless when absent (plain web).
        window.MagicTvRemoteLink = window.MagicTvRemoteLink || {};
        if (appRole === 'display') {
            window.MagicTvRemoteLink.setAppVersion = (v) => setDisplayAppVersion(v);
        }
        if (appRole === 'remote') {
            window.MagicTvRemoteLink.setEndpoint = (h, p) => setRemoteEndpoint(h, p);
            window.MagicTvRemoteLink.wake = () => wakeRemoteLink();
            // Phone tab bar drives the app's own tab system.
            window.__magicTvSwitchTab = (tab) => switchTabFromRemote(tab);
        }
    }

    let revealed = false;
    let sessionRepaired = false;
    try {
        const migration = migratePersistedState();
        sessionRepaired = migration.repaired === true;
    } catch (err) {
        console.warn('[magicTV] State migration failed:', err);
        sessionRepaired = true;
    }

    let hasSession = false;
    try {
        hasSession = collectSessionTiles().length > 0;
    } catch (err) {
        console.warn('[magicTV] Session tile scan failed:', err);
        hasSession = false;
    }
    const reveal = async () => {
        if (revealed) return;
        revealed = true;
        try {
            if (hasSession) {
                await fadeOutBootCover();
            } else {
                await revealBootScreen();
            }
        } catch {
            document.documentElement.classList.remove('is-booting');
            document.documentElement.classList.remove('is-app-pending');
            el('boot-screen')?.remove();
        }
    };

    try {
        primeBootScreen();
        Appearance.applyStyles();

        ChannelGrid.init({
            appState,
            getRefreshKey: currentRefreshKey,
            onPlay: startPlayback
        });
        RemoteModule.init({
            getDefaultOnPlay: () => startPlayback,
            switchTab,
            switchTabNav: switchTabFromRemote,
            ensureBrowserCatalog: ensureBrowserCatalogVisible,
            openTvCatalog
        });
        RadioBrowseView.init({ appState });
        RadioBridge.register({ player: RadioPlayer, module: RadioModule });
        RadioModule.init({
            openBrowser: openRadioCatalog,
            onClose: () => {
                if (appState.catalogMode === 'radio') setCatalogMode('tv');
            }
        });
        RemotePanel.bind();
        GuidePanel.init();
        BrowseView.init({
            appState,
            stampRefreshView,
            currentFilter,
            runBrowseTransition: withBrowseDrillTransition,
            syncChrome: syncBrowserRefreshBtn
        });
        PlayerChrome.init({ appState });
        HiddenChannelsSettings.init({
            appState,
            onPlay: (ch) => {
                if (appState.catalogMode === 'radio') {
                    RadioPlayer.playStation(ch?.channeluuid || channelKey(ch)).catch((err) => {
                        showAppToast(err?.message || 'Playback failed');
                    });
                    return;
                }
                startPlayback(ch);
            }
        });
        VisitedChannelsSettings.init({
            appState,
            onPlay: (ch) => {
                if (appState.catalogMode === 'radio') {
                    RadioPlayer.playStation(ch?.channeluuid || channelKey(ch)).catch((err) => {
                        showAppToast(err?.message || 'Playback failed');
                    });
                    return;
                }
                startPlayback(ch);
            }
        });

        MultiView._deferFullRestore = true;
        TvPlayer.init();
        TvPip.init();
        TvPlayer.mountVideo();
        TileFrames.warmup();
        MultiView.bindSettings();

        loadLocalState();
        ListSort.init({
            appState,
            onSortChanged: handleSortChanged,
            onCategoryFilterChanged: handleCategoryFilterChanged
        });
        PlayerChrome.updateNowPlayingHeader();

        bindViewTransitionSelect();
        bindTabs();
        bindPlayFavoritesMosaic();
        bindCreateFavoriteFolderBtn();
        bindHideOfflineStationsBtn();
        bindCatalogLayout();
        bindBrowserRefreshBtn();
        ChanBindPicker.bind();
        syncPlayFavoritesMosaicBtn();
        syncCreateFavoriteFolderBtn();
        syncHideOfflineStationsBtn();
        syncLibrarySettingsLabels();
        syncCatalogLayoutBtn();
        syncBrowserRefreshBtn();
        syncRemoteTabChrome();
        RadioModule.syncEnabledUi();
        switchTab('remote');
        if (GuidePanel.isVisible()) {
            GuidePanel.refresh().catch(() => {});
        }
        TvClock.init();
        initHeaderCollapse();
        initSettingsTabs();

        PlayerChrome.bindControls();
        PlayerChrome.bindSettings();
        HiddenChannelsSettings.bind();
        VisitedChannelsSettings.bind();
        UserDataSettings.bind();
        BrowseView.bind();
        ListSort.bind();
        ListSort.syncSortControls();
        bindBackButton();
        bindTabBarPopups();

        PlayerChrome.syncSettingsFromState();

        window.addEventListener('tv:state_changed', (e) => PlayerChrome.onPlayerStateChanged(e));

        // Clear the boot cover FIRST — restore/hydrate below may have to wait on
        // the catalog (now bounded by an internal timeout), and the boot screen
        // must never be held hostage by the network.
        await reveal();

        if (sessionRepaired) {
            showAppToast('Session data repaired — some layout was reset');
        }

        await restoreLastChannelMeta();
        PlayerChrome.updateNowPlayingHeader();

        await MultiView.hydrateMosaicFromSaved();

        // Mosaic stubs already painted in MultiView.init; streams attach on user play.
        const countriesPromise = BrowseView.refreshCountries().catch(() => {});
        // Warm Radio Browser countries/API base so first "Browse radios" is not a cold fetch.
        const radioCountriesPromise = RadioBrowseView.prefetch().catch(() => {});

        bindRemoteExternalPopoutBtn();
        RemoteExternalPopout.syncBtn();

        window.addEventListener('remote:external_popout_changed', () => {
            activateTabPanels(appState.activeTab);
            syncRemoteTabChrome();
            RemoteExternalPopout.syncBtn();
            RemoteModule.syncSplitChromeButtons?.();
        });

        window.addEventListener('remote:layout_changed', () => {
            activateTabPanels(appState.activeTab);
            syncRemoteTabChrome();
            RemoteModule.syncSplitChromeButtons?.();
            if (isSplit()) ensureBrowserCatalogVisible();
        });

        if (hasSession) {
            const modalDone = ResumeSessionModal.maybeShow();
            await revealAppBehind();
            await modalDone;
        }

        // Remote role (phone) never restores the local module chrome — the
        // remote panel is the whole surface and presses go to the TV.
        if (appRole !== 'remote') {
            RemoteModule.restoreOpenIfNeeded();
            await applyResumeWelcomeShortcut();
        } else {
            wakeRemoteLink();
        }

        await playSharedDeepLink();

        await countriesPromise;
        await radioCountriesPromise;
        warmGuideIndex().catch(() => {});
    } catch (err) {
        console.warn('[magicTV] Boot failed; revealing UI with safe defaults:', err);
        try {
            showAppToast('Session data repaired — some layout was reset');
        } catch {
            /* toast may be unavailable mid-boot */
        }
    } finally {
        await reveal();
    }
}

if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', init);
    } else {
        init();
    }
}
