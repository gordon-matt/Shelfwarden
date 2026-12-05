// shelfwardenReader — Blazor interop for epub.js (EPUB) and pdf.js (PDF). Libraries live under
// wwwroot/lib. Only `.reader-document-content` scrolls/zooms; chrome is fixed in Blazor.

(function () {
    if (window.shelfwardenReader) return;

    // --- Constants -------------------------------------------------------------------------

    var PDF_ZOOM_MIN = 0.12;
    var PDF_ZOOM_MAX = 3;
    var PDF_ZOOM_STEP = 0.12;
    var EPUB_PROGRESS_DEBOUNCE_MS = 650;
    var EPUB_FONT_MIN = 0.7;
    var EPUB_FONT_MAX = 2.2;
    var EPUB_FONT_STEP = 0.05;
    var EPUB_LOCATION_PROBE_FRAMES = 16;
    var READER_DARK_KEY = 'shelfwarden.reader.darkMode';
    var READER_PREFS_KEY = 'shelfwarden.reader.prefs';

    /**
     * Mobile two-finger pinch-to-zoom on the reader document. Disabled for now: it still
     * fights native scroll / overflow clipping / lazy pdf.js renders on small screens.
     * Trackpad ctrl+wheel zoom remains enabled. Set true to re-test after a proper rework.
     */
    var ENABLE_TOUCH_PINCH_ZOOM = false;

    /** Serialize EPUB opens — overlapping unpack() corrupts epub.js. */
    var epubMountChain = Promise.resolve();

    /** Serialize EPUB pagination, typography, and goto so manager state stays consistent. */
    var epubRenditionChain = Promise.resolve();

    function createEpubMountGate() {
        var gate = {};
        gate.promise = new Promise(function (resolve) {
            gate.resolve = resolve;
        });
        return gate;
    }

    // --- Mutable state --------------------------------------------------------------------

    var state = {
        epub: null,
        rendition: null,
        epubContainerId: null,
        epubSessionId: 0,
        epubLocationsReady: false,
        /** Open after first display+seed so next/prev/zoom never block on locations.generate(). */
        epubMountGate: createEpubMountGate(),
        /** First EPUB progress push in this session is sent immediately so Blazor/UI and DB update without waiting for debounce. */
        epubHadFirstProgressPush: false,
        /** Ignore relocated until mount seeding finishes — early events used to force OnProgress(0) before locations exist. */
        epubMountSeedDone: false,
        dotnetRef: null,
        scriptLoaded: false,
        pendingProgressTimer: null,
        currentCfi: null,
        currentPercent: 0,
        /** @type {number} Typography scale; 1 = 100% body font (EPUB reflow). */
        epubFontScale: 1,

        // PDF state
        pdfScriptLoaded: false,
        pdfDoc: null,
        pdfContainerId: null,
        pdfContainer: null,
        pdfPageCount: 0,
        pdfCurrentPage: 1,
        pdfPageObserver: null,
        pdfPageElements: new Map(),
        pdfRenderedPages: new Set(),
        pdfDotnetRef: null,
        pdfRenderQueue: Promise.resolve(),
        /** @type {number|null} Page a bookmark asked to jump to before the PDF finished mounting. */
        pendingPdfGoto: null,
        /** @type {number} Multiplier applied on top of fit-to-width pdf.js viewport scale. */
        pdfUserScale: 1,
        /** @type {function(): void|null} */
        pdfScrollListener: null,
        /** @type {HTMLDivElement|null} Inner wrapper used for CSS-transform pinch preview. */
        pdfPagesWrapper: null,
        /** Tracks reader dark preference for the content hook (epub iframe). */
        epubReaderDarkMode: false,
        epubReaderThemeHookInstalled: false,
        epubUrl: null,
        highlights: [],
        appliedCfis: [],
        bookmarkSpots: [],
        toc: [],
        currentChapter: '',
        currentHref: '',
        sentChapter: null,
        sentHref: null,
        sentBookmark: null,
        pendingSelection: null,
        selHighlightId: 0,
        searchQuery: '',
        searchGen: 0,
        /** @type {boolean|null} null until a PDF has been sampled for a text layer. */
        pdfSearchable: null,
        labels: null,
        toastTimer: null,
    };
    state.epubMountGate.resolve();

    /** Tracks epub iframe documents that already have swipe listeners attached. */
    var epubSwipeAttachedDocs = new WeakSet();

    var pdfResizeTimer = null;

    function clamp(n, lo, hi) {
        return Math.min(hi, Math.max(lo, n));
    }

    var DEFAULT_PREFS = {
        theme: 'light',
        fontScale: 1,
        margin: 20,
        lineHeight: 1.55,
        fill: 94,
        twoUp: true,
        scroll: false,
        justify: false,
        hyphenate: false,
    };

    var PAPER = {
        light: { paper: '#f7f6f3', ink: '#1c1917', link: '#6b3a38' },
        sepia: { paper: '#f3ead7', ink: '#3a2e1f', link: '#8a2b27' },
        dark: { paper: '#191412', ink: '#ded5c8', link: '#e0b15a' },
    };

    function readPrefs() {
        var prefs = Object.assign({}, DEFAULT_PREFS);
        try {
            var raw = localStorage.getItem(READER_PREFS_KEY);
            if (raw) {
                Object.assign(prefs, JSON.parse(raw));
            } else if (localStorage.getItem(READER_DARK_KEY) === '1') {
                prefs.theme = 'dark';
            }
        } catch (e) { /* private mode / blocked storage */ }
        prefs.fontScale = clamp(Number(prefs.fontScale) || 1, EPUB_FONT_MIN, EPUB_FONT_MAX);
        prefs.margin = clamp(parseInt(prefs.margin, 10) || 20, 8, 110);
        prefs.lineHeight = clamp(Number(prefs.lineHeight) || 1.55, 1.2, 2.2);
        prefs.fill = clamp(parseInt(prefs.fill, 10) || 94, 55, 100);
        prefs.twoUp = prefs.twoUp !== false;
        prefs.scroll = !!prefs.scroll;
        prefs.justify = !!prefs.justify;
        prefs.hyphenate = !!prefs.hyphenate;
        if (prefs.theme !== 'dark') prefs.theme = 'light';
        return prefs;
    }

    function writePrefs(prefs) {
        try {
            localStorage.setItem(READER_PREFS_KEY, JSON.stringify(prefs));
            localStorage.setItem(READER_DARK_KEY, prefs.theme === 'dark' ? '1' : '0');
        } catch (e) { /* private mode / blocked storage */ }
    }

    function readReaderDarkMode() {
        return readPrefs().theme === 'dark';
    }

    function applyChromeTheme(theme) {
        var root = document.documentElement;
        root.classList.toggle('reader-dark', theme === 'dark');
        root.classList.toggle('reader-theme-dark', theme === 'dark');
        root.classList.remove('reader-theme-sepia');
        root.setAttribute('data-reader-theme', theme === 'dark' ? 'dark' : 'light');
    }

    function applyReaderLayoutPrefs(prefs) {
        var shell = document.querySelector('.reader-shell');
        if (!shell) return;
        shell.style.setProperty('--reader-fill', readerIsNarrow() ? '100%' : (prefs.fill + '%'));
        shell.classList.toggle('reader-scroll', !!prefs.scroll);
        shell.classList.toggle('reader-spread', !!prefs.twoUp && !prefs.scroll);
    }

    var EPUB_READER_THEME_KEY = 'shelfwarden-reader-theme';

    function epubContentCss(prefs) {
        var tone = PAPER[prefs.theme] || PAPER.light;
        var align = prefs.justify ? 'justify' : 'start';
        var hyphens = prefs.hyphenate ? 'auto' : 'manual';
        return [
            'body { background: ' + tone.paper + ' !important; color: ' + tone.ink + ' !important;',
            'line-height: ' + prefs.lineHeight + ' !important; padding: ' + prefs.margin + 'px !important; }',
            'p, li, div, span, h1, h2, h3, h4, h5, h6 { color: inherit !important; }',
            'p { text-align: ' + align + ' !important; hyphens: ' + hyphens + ' !important; }',
            'a { color: ' + tone.link + ' !important; }',
            '::selection { background: rgba(168, 134, 47, 0.35); }',
            '::highlight(sw-search) { background-color: rgba(226, 179, 64, 0.55); color: inherit; }',
        ].join('\n');
    }

    /** epub.js themes.select() stacks styles and cannot reliably revert to light — use addStylesheetCss instead. */
    function cleanupLegacyEpubThemeStyles(content) {
        if (!content || !content.document) return;
        var doc = content.document;
        var legacy = doc.getElementById('epubjs-inserted-css-shelfwarden-dark');
        if (legacy && legacy.parentNode) {
            legacy.parentNode.removeChild(legacy);
        }
        if (typeof content.removeClass === 'function') {
            content.removeClass('shelfwarden-dark');
        }
    }

    function applyEpubReaderThemeToContent(content) {
        if (!content || typeof content.addStylesheetCss !== 'function') return;
        cleanupLegacyEpubThemeStyles(content);
        content.addStylesheetCss(epubContentCss(readPrefs()), EPUB_READER_THEME_KEY);
    }

    function applyEpubReaderTheme() {
        var prefs = readPrefs();
        state.epubReaderDarkMode = prefs.theme === 'dark';
        var r = state.rendition;
        if (!r || typeof r.getContents !== 'function') return;
        try {
            r.getContents().forEach(function (content) {
                applyEpubReaderThemeToContent(content);
            });
        } catch (err) {
            console.warn('EPUB reader theme', err);
        }
    }

    function installEpubReaderThemeHook(sessionId) {
        var r = state.rendition;
        if (!r || !r.hooks || !r.hooks.content || state.epubReaderThemeHookInstalled) return;
        state.epubReaderThemeHookInstalled = true;
        r.hooks.content.register(function (contents) {
            if (sessionId !== state.epubSessionId) return;
            applyEpubReaderThemeToContent(contents);
            attachEpubSelection(contents, sessionId);
            paintEpubSearch(contents);
        });
    }

    function setReaderDarkMode(on) {
        var prefs = readPrefs();
        prefs.theme = on ? 'dark' : 'light';
        writePrefs(prefs);
        applyChromeTheme(prefs.theme);
        applyEpubReaderTheme();
        if (state.rendition) paintEpubHighlights();
    }

    function delay(ms) {
        return new Promise(function (resolve) {
            setTimeout(resolve, ms);
        });
    }

    function nextFrame() {
        return new Promise(function (resolve) {
            requestAnimationFrame(resolve);
        });
    }

    function reopenEpubMountGate() {
        if (state.epubMountGate && typeof state.epubMountGate.resolve === 'function') {
            state.epubMountGate.resolve();
        }
        var g = createEpubMountGate();
        g.resolve();
        state.epubMountGate = g;
    }

    /**
     * @param {number} sessionId
     * @param {string} label — console label on failure
     * @param {function(): Promise<void>} work
     */
    function chainEpubRendition(sessionId, label, work) {
        epubRenditionChain = epubRenditionChain.then(async function () {
            await state.epubMountGate.promise;
            if (sessionId !== state.epubSessionId) return;
            await work();
        }).catch(function (e) {
            console.warn(label, e);
        });
    }

    // --- Zoom adapters & EPUB typography -------------------------------------------------

    /**
     * @returns {ShelfwardenReaderAdapter|null}
     */
    function getActiveAdapter() {
        if (state.rendition) {
            return {
                format: 'epub',
                zoomIn: function () { adjustEpubFontScale(1); },
                zoomOut: function () { adjustEpubFontScale(-1); },
                resetZoom: function () { setEpubFontScale(1); },
                setScale: function (s) { setEpubFontScale(s); },
            };
        }
        if (state.pdfDoc && state.pdfContainer) {
            return {
                format: 'pdf',
                zoomIn: function () { adjustPdfUserScale(1); },
                zoomOut: function () { adjustPdfUserScale(-1); },
                resetZoom: function () { setPdfUserScale(1); },
                setScale: function (s) { setPdfUserScale(s); },
            };
        }
        return null;
    }

    function setPdfUserScale(s) {
        state.pdfUserScale = clamp(s, PDF_ZOOM_MIN, PDF_ZOOM_MAX);
        refreshPdfZoom();
    }

    function adjustPdfUserScale(direction) {
        setPdfUserScale(state.pdfUserScale + direction * PDF_ZOOM_STEP);
    }

    function setEpubFontScale(s) {
        state.epubFontScale = clamp(s, EPUB_FONT_MIN, EPUB_FONT_MAX);
        applyEpubTypography();
    }

    function adjustEpubFontScale(direction) {
        setEpubFontScale(state.epubFontScale + direction * EPUB_FONT_STEP);
    }

    function applyEpubTypography() {
        var sessionId = state.epubSessionId;
        epubRenditionChain = epubRenditionChain.then(async function () {
            await state.epubMountGate.promise;
            if (sessionId !== state.epubSessionId) return;
            return applyEpubTypographyAsync(sessionId);
        }).catch(function (err) {
            console.warn('EPUB typography chain', err);
        });
    }

    /**
     * epub.js defines r.next on the prototype before start() creates r.manager; calling next() then throws.
     * Wait for started + verify manager before navigation.
     */
    async function whenEpubManagerReady(r, sessionId) {
        if (!r || sessionId !== state.epubSessionId) return false;
        if (r.started && typeof r.started.then === 'function') {
            await r.started;
        }
        if (sessionId !== state.epubSessionId) return false;
        return !!(r.manager && r.book);
    }

    function detachRelocatedListener(r, handler) {
        if (!r || !handler) return;
        try {
            if (typeof r.off === 'function') {
                r.off('relocated', handler);
            } else if (typeof r.removeListener === 'function') {
                r.removeListener('relocated', handler);
            }
        } catch (e) { /* ignore */ }
    }

    /**
     * Ensures currentCfi matches the visible spread after next/prev (avoids typography using a stale CFI).
     */
    function waitForRelocated(r, ms) {
        return new Promise(function (resolve) {
            if (!r) {
                resolve();
                return;
            }
            var done = false;
            var timer = setTimeout(finish, ms || 900);
            function finish() {
                if (done) return;
                done = true;
                clearTimeout(timer);
                detachRelocatedListener(r, handler);
                resolve();
            }
            function handler() {
                finish();
            }
            r.on('relocated', handler);
        });
    }

    async function applyEpubTypographyAsync(sessionId) {
        if (sessionId !== state.epubSessionId) return;
        var r = state.rendition;
        if (!r) return;
        var pct = Math.round(100 * state.epubFontScale);
        var size = pct + '%';
        try {
            if (r.themes && typeof r.themes.fontSize === 'function') {
                r.themes.fontSize(size);
            } else if (r.themes && typeof r.themes.default === 'function') {
                r.themes.default({ body: { 'font-size': size + ' !important' } });
            }
        } catch (err) {
            console.warn('EPUB typography update failed', err);
        }
        try {
            var host = state.epubContainerId ? document.getElementById(state.epubContainerId) : null;
            if (host) {
                host.style.width = '';
                host.style.height = '';
            }
            if (typeof r.resize === 'function') {
                r.resize();
            }
        } catch (e) { /* ignore */ }
        // Never call rendition.display() here — it reloads the spread and was causing random
        // jumps back + visible flicker. Font + resize must preserve the current location.
    }

    // --- EPUB progress --------------------------------------------------------------------

    function normalizeLocationsPercentage(raw) {
        if (raw == null || typeof raw !== 'number' || isNaN(raw)) return null;
        if (raw >= 0 && raw <= 1) return Math.round(raw * 100);
        if (raw > 1 && raw <= 100) return Math.round(raw);
        return null;
    }

    function spineProgressPercentFromLocation(book, location) {
        if (!book || !book.spine || !location || !location.start) return null;
        var spine = book.spine;
        var len = typeof spine.length === 'number' ? spine.length : null;
        if (!len && spine.items && typeof spine.items.length === 'number') {
            len = spine.items.length;
        }
        if (!len || len < 1) return null;

        var idx = location.start.index;
        if (typeof idx === 'number' && idx >= 0) {
            var disp = location.start.displayed;
            var page = disp && typeof disp.page === 'number' ? disp.page : 1;
            var total = disp && typeof disp.total === 'number' && disp.total > 0 ? disp.total : 1;
            var within = (page - 1 + 0.35) / total;
            var frac = (idx + clamp(within, 0, 1)) / len;
            return Math.round(clamp(frac, 0, 1) * 100);
        }

        var href = location.start.href;
        if (!href) return null;
        var hrefNorm = String(href).split('#')[0].split('/').pop() || '';
        for (var i = 0; i < len; i++) {
            var item = typeof spine.get === 'function' ? spine.get(i) : spine.items[i];
            if (!item) continue;
            var ih = item.href || '';
            var itemBase = String(ih).split('#')[0].split('/').pop() || '';
            if (!itemBase) continue;
            if (href === ih || href.indexOf(itemBase) >= 0 || itemBase === hrefNorm
                || hrefNorm.indexOf(itemBase) >= 0 || ih.indexOf(hrefNorm) >= 0) {
                return Math.round(((i + 0.35) / len) * 100);
            }
        }
        return null;
    }

    function computeEpubProgressPercent(book, location) {
        if (!location || !location.start) return 0;
        var sp = location.start.percentage;
        if (typeof sp === 'number' && !isNaN(sp)) {
            var fromRendition = normalizeLocationsPercentage(sp);
            if (fromRendition != null) return clamp(fromRendition, 0, 100);
        }
        var cfi = location.start.cfi;
        var fromLoc = null;
        if (state.epubLocationsReady && book && book.locations && cfi) {
            try {
                fromLoc = normalizeLocationsPercentage(book.locations.percentageFromCfi(cfi));
            } catch (e) { /* ignore */ }
        }
        if (fromLoc != null) return clamp(fromLoc, 0, 100);
        var fromSpine = spineProgressPercentFromLocation(book, location);
        if (fromSpine != null) return clamp(fromSpine, 0, 100);
        return 0;
    }

    /**
     * epub.js often leaves rendition.currentLocation() as undefined when the manager returns a
     * Promise (the library never returns that Promise). After locations.generate, reportLocation()
     * fills rendition.location — use that to seed progress so Blazor is not stuck at 0%.
     */
    async function seedEpubProgressAfterMount(sessionId) {
        var r = state.rendition;
        var book = state.epub;
        if (!r || !book || sessionId !== state.epubSessionId) return;
        try {
            if (typeof r.reportLocation === 'function') {
                r.reportLocation();
            }
            await delay(0);
            var loc = null;
            for (var attempt = 0; attempt < EPUB_LOCATION_PROBE_FRAMES; attempt++) {
                await nextFrame();
                if (sessionId !== state.epubSessionId) return;
                loc = r.location;
                if (loc && loc.start && loc.start.cfi) break;
            }
            if (!loc || !loc.start || !loc.start.cfi) return;
            var cfi = loc.start.cfi;
            var percent = computeEpubProgressPercent(book, loc);
            state.currentCfi = cfi;
            state.currentPercent = percent;
            state.currentHref = loc.start.href || '';
            state.currentChapter = chapterForHref(state.currentHref);
            scheduleProgressPush(percent, cfi);
            notifyPlace(false);
        } catch (e) {
            console.warn('EPUB progress seed failed', e);
        }
    }

    function scheduleProgressPush(percent, cfi) {
        if (!state.dotnetRef) return;
        var sessionId = state.epubSessionId;
        if (!state.epubHadFirstProgressPush) {
            state.epubHadFirstProgressPush = true;
            try {
                if (sessionId === state.epubSessionId && state.dotnetRef) {
                    state.dotnetRef.invokeMethodAsync('OnProgress', percent, null, cfi || null);
                }
            } catch (err) {
                console.warn('EPUB progress (initial) failed', err);
            }
        }
        if (state.pendingProgressTimer) clearTimeout(state.pendingProgressTimer);
        state.pendingProgressTimer = setTimeout(function () {
            try {
                if (sessionId !== state.epubSessionId || !state.dotnetRef) return;
                state.dotnetRef.invokeMethodAsync('OnProgress', percent, null, cfi || null);
            } catch (err) {
                console.warn('Progress push failed', err);
            }
        }, EPUB_PROGRESS_DEBOUNCE_MS);
    }

    function installEpubRelocatedHandler(sessionId) {
        state.epubMountSeedDone = false;
        state.rendition.on('relocated', function (location) {
            if (sessionId !== state.epubSessionId || !state.epubMountSeedDone) return;
            var cfi = location && location.start ? location.start.cfi : null;
            var percent = computeEpubProgressPercent(state.epub, location);
            state.currentCfi = cfi;
            state.currentPercent = percent;
            state.currentHref = location && location.start && location.start.href ? location.start.href : '';
            state.currentChapter = chapterForHref(state.currentHref);
            hideSelbar();
            scheduleProgressPush(percent, cfi);
            notifyPlace(false);
        });
    }

    function startBackgroundEpubLocationIndex(sessionId) {
        Promise.resolve().then(async function () {
            try {
                if (sessionId !== state.epubSessionId || !state.epub || !state.epub.locations) return;
                await state.epub.locations.generate(1024);
                if (sessionId !== state.epubSessionId) return;
                state.epubLocationsReady = true;
                var r = state.rendition;
                if (r && typeof r.reportLocation === 'function') {
                    r.reportLocation();
                }
            } catch (err) {
                if (sessionId === state.epubSessionId) {
                    console.warn('EPUB locations generation skipped', err);
                    state.epubLocationsReady = false;
                }
            }
        });
    }

    // --- PDF ------------------------------------------------------------------------------

    function invalidateAllPdfRenders() {
        state.pdfRenderedPages.clear();
        state.pdfPageElements.forEach(function (wrapper) {
            var h = wrapper.offsetHeight;
            if (h > 0) {
                wrapper.style.minHeight = h + 'px';
            }
            // Clear the canvas so every page is in a consistent blank state at the new
            // scale. Pages re-render via the offscreen-swap path: visible pages are
            // queued immediately by rerenderVisiblePdfPages (so their blank period is
            // minimal), while off-screen pages re-render lazily as they scroll into view.
            // This prevents the "mixed sizes" artifact where some pages show old-scale
            // canvases while others already show new-scale canvases.
            var c = wrapper.querySelector('canvas');
            if (c) {
                c.width = 0;
                c.height = 0;
                c.style.width = '';
                c.style.height = '';
            }
        });
    }

    function rerenderVisiblePdfPages() {
        if (!state.pdfDoc || !state.pdfContainer) return;
        var el = state.pdfContainer;
        var rootRect = el.getBoundingClientRect();
        state.pdfPageElements.forEach(function (wrapper, pageNum) {
            var rect = wrapper.getBoundingClientRect();
            if (rect.bottom > rootRect.top - 120 && rect.top < rootRect.bottom + 120) {
                state.pdfRenderedPages.delete(pageNum);
                renderPdfPage(pageNum);
            }
        });
    }

    /**
     * Derive the active page from scroll geometry (not IntersectionObserver batches — those
     * only report *changed* entries, which wrongly jumps the current page after zoom/layout).
     */
    function syncPdfCurrentPageFromViewport() {
        if (!state.pdfDoc || !state.pdfContainer || !state.pdfPageCount) return;
        var root = state.pdfContainer;
        var st = root.scrollTop;
        var ch = root.clientHeight;
        if (ch <= 0) return;

        var anchorY = st + ch * 0.38;
        var bestPage = state.pdfCurrentPage || 1;
        var bestVis = -1;
        var bestDist = Infinity;

        state.pdfPageElements.forEach(function (wrapper, pageNum) {
            var top = wrapper.offsetTop;
            var h = wrapper.offsetHeight || 1;
            var bottom = top + h;
            var visTop = Math.max(top, st);
            var visBot = Math.min(bottom, st + ch);
            var vis = Math.max(0, visBot - visTop);
            var mid = (top + bottom) / 2;
            var dist = Math.abs(mid - anchorY);

            if (vis > bestVis + 0.5) {
                bestVis = vis;
                bestDist = dist;
                bestPage = pageNum;
            } else if (Math.abs(vis - bestVis) <= 0.5 && vis > 0 && dist < bestDist) {
                bestDist = dist;
                bestPage = pageNum;
            }
        });

        if (bestPage !== state.pdfCurrentPage) {
            state.pdfCurrentPage = bestPage;
            schedulePdfProgressPush();
        }
        state.currentHref = String(state.pdfCurrentPage || 1);
        state.currentChapter = chapterForPdfPage(state.pdfCurrentPage || 1);
        notifyPlace(false);
    }

    var pdfScrollSyncTimer = null;
    function schedulePdfScrollSync() {
        if (pdfScrollSyncTimer) clearTimeout(pdfScrollSyncTimer);
        pdfScrollSyncTimer = setTimeout(function () {
            pdfScrollSyncTimer = null;
            syncPdfCurrentPageFromViewport();
        }, 40);
    }

    function refreshPdfZoom() {
        if (!state.pdfDoc || !state.pdfContainer) return;
        var el = state.pdfContainer;

        syncPdfCurrentPageFromViewport();
        var anchorPage = clamp(state.pdfCurrentPage || 1, 1, state.pdfPageCount);
        var wrapper = state.pdfPageElements.get(anchorPage);
        var oldH = wrapper && wrapper.offsetHeight > 0 ? wrapper.offsetHeight : 1;
        var yInPage = wrapper ? clamp(el.scrollTop - wrapper.offsetTop, 0, Math.max(0, oldH - 1)) : 0;
        var fraction = oldH > 0 ? yInPage / oldH : 0;

        invalidateAllPdfRenders();

        renderPdfPage(anchorPage);
        if (anchorPage > 1) renderPdfPage(anchorPage - 1);
        if (anchorPage < state.pdfPageCount) renderPdfPage(anchorPage + 1);
        rerenderVisiblePdfPages();

        state.pdfRenderQueue = state.pdfRenderQueue.then(function () {
            var w = state.pdfPageElements.get(anchorPage);
            if (w && el) {
                var nh = Math.max(1, w.offsetHeight);
                var target = w.offsetTop + fraction * nh;
                el.scrollTop = clamp(target, 0, Math.max(0, el.scrollHeight - el.clientHeight));
            }
            return new Promise(function (resolve) {
                requestAnimationFrame(function () {
                    syncPdfCurrentPageFromViewport();
                    resolve();
                });
            });
        });
    }

    function schedulePdfLayoutRefresh() {
        if (!state.pdfDoc || !state.pdfContainer) return;
        clearTimeout(pdfResizeTimer);
        pdfResizeTimer = setTimeout(function () {
            refreshPdfZoom();
        }, 120);
    }

    if (typeof window !== 'undefined') {
        window.addEventListener('resize', schedulePdfLayoutRefresh);
    }

    function touchPairDistance(t0, t1) {
        var dx = t0.clientX - t1.clientX;
        var dy = t0.clientY - t1.clientY;
        return Math.sqrt(dx * dx + dy * dy);
    }

    var savedViewportContent = null;

    /**
     * Optional viewport hint while the reader is open (restored on dispose). Helps mobile
     * layouts without permanently locking user zoom for the whole app.
     */
    function applyReaderChromeViewport(active) {
        var m = document.querySelector('meta[name="viewport"]');
        if (!m) return;
        if (active) {
            if (savedViewportContent === null) {
                savedViewportContent = m.getAttribute('content') || '';
            }
            m.setAttribute('content',
                'width=device-width, initial-scale=1, viewport-fit=cover, interactive-widget=resizes-content');
        } else if (savedViewportContent !== null) {
            m.setAttribute('content', savedViewportContent);
            savedViewportContent = null;
        }
    }

    /**
     * Ctrl+wheel (trackpad pinch) + two-finger pinch zoom for PDF and EPUB.
     *
     * PDF: no canvas operations happen mid-gesture (would blank the page). The new scale
     * is committed and pages re-rendered in one pass when the fingers lift.
     *
     * EPUB: font resize is applied once per gesture — it's too heavy to do every frame.
     *
     * Navigation-during-zoom is prevented by two mechanisms:
     *   1. preventDefault on touchstart (2 fingers) aborts any in-progress browser pan.
     *   2. A short cooldown after gesture end blocks the "trailing" single-finger scroll
     *      that would otherwise fire while the second finger is still lifting.
     *
     * Pages-disappearing-during-pinch was caused by CSS transform: scale() on an element
     * inside overflow:auto — the scroll container clips the transformed content. We no
     * longer apply any CSS transform mid-gesture; the scale is only committed at the end.
     */
    function attachDocumentZoomInteraction(element) {
        if (!element || element.dataset.swZoomGuard === '1') return;
        element.dataset.swZoomGuard = '1';

        element.addEventListener('wheel', function (e) {
            if (!e.ctrlKey) return;
            e.preventDefault();
            if (state.rendition) {
                adjustEpubFontScale(e.deltaY > 0 ? -1 : 1);
            } else if (state.pdfDoc) {
                adjustPdfUserScale(e.deltaY > 0 ? -1 : 1);
            }
        }, { passive: false });

        if (ENABLE_TOUCH_PINCH_ZOOM) {
            var pinchStartDist = 0;
            var pinchStartPdf = 1;
            var pinchStartEpub = 1;
            var pinchPendingFactor = 1;

            // After a pinch ends, the finger that lifts last can still produce touchmove
            // events that scroll the PDF to a different page. Block those for a short window.
            var pinchActive = false;
            var pinchCooldownTimer = null;

            function beginPinchCooldown() {
                pinchActive = true;
                if (pinchCooldownTimer) clearTimeout(pinchCooldownTimer);
                pinchCooldownTimer = setTimeout(function () {
                    pinchActive = false;
                }, 380);
            }

            element.addEventListener('touchstart', function (e) {
                if (e.touches.length === 2) {
                    // preventDefault on touchstart (non-passive) cancels any browser pan/scroll
                    // that began when the first finger landed before the second arrived.
                    e.preventDefault();
                    // Also cancel the cooldown — the user put a second finger down again.
                    pinchActive = false;
                    if (pinchCooldownTimer) { clearTimeout(pinchCooldownTimer); pinchCooldownTimer = null; }
                    pinchStartDist = touchPairDistance(e.touches[0], e.touches[1]);
                    pinchStartPdf = state.pdfUserScale;
                    pinchStartEpub = state.epubFontScale;
                    pinchPendingFactor = 1;
                }
            }, { passive: false });

            element.addEventListener('touchmove', function (e) {
                if (pinchActive && e.touches.length < 2) {
                    // Block the trailing single-finger scroll during the cooldown window.
                    e.preventDefault();
                    return;
                }
                if (e.touches.length !== 2 || pinchStartDist <= 0) return;
                e.preventDefault();
                var d = touchPairDistance(e.touches[0], e.touches[1]);
                pinchPendingFactor = d / pinchStartDist;
            }, { passive: false });

            function endPinchGesture() {
                if (pinchStartDist <= 0) return;
                beginPinchCooldown();
                // Dampen the raw distance ratio so a wide finger spread doesn't jump to an
                // extreme scale in one gesture. Math.pow(x, 0.65) compresses the magnitude
                // while preserving direction — e.g. a 3× spread → ~2× zoom.
                var rawFactor = clamp(pinchPendingFactor, 0.15, 6);
                var factor = rawFactor >= 1
                    ? Math.pow(rawFactor, 0.65)
                    : 1 / Math.pow(1 / rawFactor, 0.65);
                if (state.pdfDoc) {
                    setPdfUserScale(clamp(pinchStartPdf * factor, PDF_ZOOM_MIN, PDF_ZOOM_MAX));
                } else if (state.rendition) {
                    setEpubFontScale(clamp(pinchStartEpub * factor, EPUB_FONT_MIN, EPUB_FONT_MAX));
                }
                pinchStartDist = 0;
            }

            element.addEventListener('touchend', function (e) {
                if (e.touches.length < 2) endPinchGesture();
            }, { passive: true });

            element.addEventListener('touchcancel', function () {
                if (pinchStartDist > 0) beginPinchCooldown();
                pinchStartDist = 0;
            }, { passive: true });
        }
    }

    function loadScript(src) {
        return new Promise(function (resolve, reject) {
            if (document.querySelector('script[data-src="' + src + '"]')) {
                resolve();
                return;
            }
            var script = document.createElement('script');
            script.src = src;
            script.async = true;
            script.dataset.src = src;
            script.onload = function () { resolve(); };
            script.onerror = function () { reject(new Error('Failed to load ' + src)); };
            document.head.appendChild(script);
        });
    }

    async function ensureEpubJsLoaded() {
        if (state.scriptLoaded && window.ePub) return;
        // We self-host both libraries under wwwroot/lib (managed by libman.json) so the reader
        // works offline and isn't subject to CDN availability — cdnjs only stocks epub.js up
        // to 0.2.15 which lacks the modern Rendition API we depend on.
        await loadScript('lib/jszip/dist/jszip.min.js');
        await loadScript('lib/epubjs/dist/epub.min.js');
        state.scriptLoaded = true;
    }

    async function ensurePdfJsLoaded() {
        if (state.pdfScriptLoaded && window.pdfjsLib) return;
        await loadScript('lib/pdfjs/build/pdf.min.js');
        // pdf.js needs an explicit pointer to its worker script. We host the worker file
        // alongside the main library so the same origin / cache-control policy applies.
        if (window.pdfjsLib && window.pdfjsLib.GlobalWorkerOptions) {
            window.pdfjsLib.GlobalWorkerOptions.workerSrc = 'lib/pdfjs/build/pdf.worker.min.js';
        }
        state.pdfScriptLoaded = true;
    }

    var pdfProgressTimer = null;
    function schedulePdfProgressPush() {
        if (!state.pdfDotnetRef || !state.pdfPageCount) return;
        if (pdfProgressTimer) clearTimeout(pdfProgressTimer);
        pdfProgressTimer = setTimeout(function () {
            var raw = (state.pdfCurrentPage / state.pdfPageCount) * 100;
            var percent = Math.min(100, Math.max(0, Math.round(raw)));
            if (percent === 0 && state.pdfCurrentPage > 0 && state.pdfCurrentPage < state.pdfPageCount) {
                percent = 1;
            }
            try {
                state.pdfDotnetRef.invokeMethodAsync('OnProgress', percent, state.pdfCurrentPage, null);
            } catch (err) {
                console.warn('PDF progress push failed', err);
            }
        }, 750);
    }

    /**
     * Render one PDF page. Pages render lazily as they scroll into view.
     * Renders into an offscreen canvas first, then swaps it into the DOM in one
     * synchronous step. This means the page goes from "placeholder / previous render"
     * directly to fully-painted content with no partially-drawn intermediate frame.
     */
    async function renderPdfPage(pageNum) {
        if (!state.pdfDoc || state.pdfRenderedPages.has(pageNum)) return;
        state.pdfRenderedPages.add(pageNum);

        // Serialise renders so a fast scroll doesn't queue 500 concurrent canvas allocations
        // (pdf.js will happily try and OOM the tab).
        state.pdfRenderQueue = state.pdfRenderQueue.then(async function () {
            var pageWrapper = state.pdfPageElements.get(pageNum);
            if (!pageWrapper) return;

            try {
                var page = await state.pdfDoc.getPage(pageNum);

                // Fit entire page in the scroll viewport (min of width / height), then apply user zoom.
                var dpr = window.devicePixelRatio || 1;
                var pad = pdfPagePadding();
                var padX = pad.x;
                var padY = pad.y;
                var availableWidth = Math.max(32, state.pdfContainer.clientWidth - padX);
                var availableHeight = Math.max(48, state.pdfContainer.clientHeight - padY);
                var unscaledViewport = page.getViewport({ scale: 1 });
                var scaleW = availableWidth / unscaledViewport.width;
                var scaleH = availableHeight / unscaledViewport.height;
                var fitScale = Math.max(0.06, Math.min(scaleW, scaleH));
                var cssViewport = page.getViewport({ scale: fitScale * state.pdfUserScale });
                var viewport = page.getViewport({ scale: fitScale * state.pdfUserScale * dpr });

                // Render into an offscreen canvas first so the visible DOM canvas is never blank.
                var offscreen = document.createElement('canvas');
                offscreen.width = viewport.width;
                offscreen.height = viewport.height;
                await page.render({ canvasContext: offscreen.getContext('2d'), viewport: viewport }).promise;

                // Atomic swap: insert the fully-rendered canvas before removing the old one.
                // The old pixels stay on-screen until the new frame is composited — no blank flash.
                offscreen.style.display = 'block';
                offscreen.style.width = (viewport.width / dpr) + 'px';
                offscreen.style.height = (viewport.height / dpr) + 'px';
                var oldCanvas = pageWrapper.querySelector('canvas');
                if (oldCanvas) {
                    pageWrapper.insertBefore(offscreen, oldCanvas);
                    pageWrapper.removeChild(oldCanvas);
                } else {
                    pageWrapper.appendChild(offscreen);
                }
                pageWrapper.style.minHeight = '';
                await buildPdfTextLayer(page, pageWrapper, cssViewport);
            } catch (err) {
                console.warn('Failed to render PDF page ' + pageNum, err);
                state.pdfRenderedPages.delete(pageNum);
            }
        });
    }

    /**
     * Give every not-yet-rendered page an estimated height so the scroll container has a stable
     * total height *before* any page paints. Without this, pages above a bookmark/resume target
     * are collapsed to ~0px while loading, so scrolling to page N lands in the wrong place and the
     * position jumps around as earlier pages render in. Estimated from page 1's aspect ratio.
     */
    async function applyPdfPlaceholderHeights() {
        if (!state.pdfDoc || !state.pdfContainer) return;
        try {
            var firstPage = await state.pdfDoc.getPage(1);
            var vp = firstPage.getViewport({ scale: 1 });
            var pad = pdfPagePadding();
            var availableWidth = Math.max(32, state.pdfContainer.clientWidth - pad.x);
            var availableHeight = Math.max(48, state.pdfContainer.clientHeight - pad.y);
            var fitScale = Math.max(0.06, Math.min(availableWidth / vp.width, availableHeight / vp.height));
            var estimated = Math.round(vp.height * fitScale * state.pdfUserScale);
            if (estimated <= 0) return;
            state.pdfPageElements.forEach(function (el) {
                var pageNum = parseInt(el.dataset.page, 10);
                if (!state.pdfRenderedPages.has(pageNum)) {
                    el.style.minHeight = estimated + 'px';
                }
            });
        } catch (err) {
            // Non-fatal: navigation still works, it just may need the delayed re-align below.
            console.warn('applyPdfPlaceholderHeights failed', err);
        }
    }

    /**
     * Scroll a page into view robustly, even while the document is still loading. Renders the target
     * (plus neighbours) and re-aligns a few times as nearby pages finish painting and shift offsets,
     * which is what previously made bookmark jumps miss while the book was loading.
     */
    function scrollToPdfPage(pageNumber, smooth) {
        if (!pageNumber) return false;
        // Called before the document finished mounting: remember it and apply once ready.
        if (!state.pdfPageElements.size || !state.pdfDoc) {
            state.pendingPdfGoto = pageNumber;
            return false;
        }
        var clamped = Math.max(1, Math.min(state.pdfPageCount, pageNumber));
        var el = state.pdfPageElements.get(clamped);
        if (!el) return false;

        renderPdfPage(clamped);
        if (clamped + 1 <= state.pdfPageCount) renderPdfPage(clamped + 1);
        if (clamped - 1 >= 1) renderPdfPage(clamped - 1);

        el.scrollIntoView({ block: 'start', behavior: smooth ? 'smooth' : 'auto' });
        state.pdfCurrentPage = clamped;

        [120, 400, 800].forEach(function (delay) {
            setTimeout(function () {
                var target = state.pdfPageElements.get(clamped);
                if (target) target.scrollIntoView({ block: 'start' });
                schedulePdfScrollSync();
            }, delay);
        });
        return true;
    }

    function buildPdfPagePlaceholders() {
        state.pdfContainer.innerHTML = '';
        state.pdfPageElements.clear();
        state.pdfRenderedPages.clear();

        // Inner wrapper: CSS transform is applied here during pinch for a smooth preview
        // without touching canvas content. The outer container keeps its scroll position.
        var pagesWrapper = document.createElement('div');
        pagesWrapper.className = 'pdf-pages-wrapper';
        state.pdfContainer.appendChild(pagesWrapper);
        state.pdfPagesWrapper = pagesWrapper;

        for (var i = 1; i <= state.pdfPageCount; i++) {
            var pageWrapper = document.createElement('div');
            pageWrapper.className = 'pdf-page';
            pageWrapper.dataset.page = i;

            var canvas = document.createElement('canvas');
            pageWrapper.appendChild(canvas);

            var label = document.createElement('div');
            label.className = 'pdf-page-label';
            label.textContent = 'Page ' + i + ' / ' + state.pdfPageCount;
            pageWrapper.appendChild(label);

            pagesWrapper.appendChild(pageWrapper);
            state.pdfPageElements.set(i, pageWrapper);
        }
    }

    function setupPdfObserver() {
        if (state.pdfPageObserver) state.pdfPageObserver.disconnect();

        // 0.5 means a page becomes "current" once its midpoint crosses the viewport
        // midpoint, which matches what users intuitively think of as the current page.
        state.pdfPageObserver = new IntersectionObserver(function (entries) {
            entries.forEach(function (entry) {
                if (entry.isIntersecting) {
                    var pageNum = parseInt(entry.target.dataset.page, 10);
                    renderPdfPage(pageNum);
                    if (pageNum + 1 <= state.pdfPageCount) renderPdfPage(pageNum + 1);
                    if (pageNum - 1 >= 1) renderPdfPage(pageNum - 1);
                }
            });
            // Never derive current page from `entries` alone — it is only a delta batch.
            schedulePdfScrollSync();
        }, {
            root: state.pdfContainer,
            threshold: [0.1, 0.5, 0.9],
        });

        state.pdfPageElements.forEach(function (el) {
            state.pdfPageObserver.observe(el);
        });
    }

    // --- EPUB swipe navigation -----------------------------------------------------------

    /**
     * Attach touchstart/touchend swipe-detection to an epub.js view's iframe document.
     * Called on every `rendered` event so new spreads/sections are covered after navigation.
     * Uses a WeakSet so duplicate attachment is a no-op even if epub.js fires `rendered`
     * multiple times for the same view.
     */
    function attachSwipeToEpubView(view, sessionId) {
        if (!view) return;
        var doc = null;
        try {
            doc = view.document || (view.iframe && view.iframe.contentDocument);
        } catch (e) { return; }
        if (!doc || epubSwipeAttachedDocs.has(doc)) return;
        epubSwipeAttachedDocs.add(doc);

        var startX = 0, startY = 0, nTouches = 0;

        doc.addEventListener('touchstart', function (e) {
            nTouches = e.touches.length;
            if (e.touches.length === 1) {
                startX = e.touches[0].clientX;
                startY = e.touches[0].clientY;
            }
        }, { passive: true });

        doc.addEventListener('touchend', function (e) {
            if (sessionId !== state.epubSessionId) return;
            if (nTouches !== 1 || e.changedTouches.length < 1) return;
            var dx = e.changedTouches[0].clientX - startX;
            var dy = e.changedTouches[0].clientY - startY;
            // Require a clear horizontal swipe: at least 40 px and not more diagonal than 3:4.
            if (Math.abs(dx) < 40 || Math.abs(dy) > Math.abs(dx) * 0.75) return;
            if (dx < 0) {
                window.shelfwardenReader.nextPage();
            } else {
                window.shelfwardenReader.prevPage();
            }
        }, { passive: true });
    }

    /**
     * Subscribe to the epub.js `rendered` event so every new spread/section gets swipe
     * listeners, and also attach to any views that are already rendered at mount time.
     */
    function installEpubSwipeHandlers(sessionId) {
        var r = state.rendition;
        if (!r) return;
        r.on('rendered', function (section, view) {
            if (sessionId !== state.epubSessionId) return;
            attachSwipeToEpubView(view, sessionId);
        });
        // Cover views that are already displayed before the listener was registered.
        try {
            var initial = typeof r.getContents === 'function' ? r.getContents() : [];
            if (Array.isArray(initial)) {
                initial.forEach(function (c) { attachSwipeToEpubView(c, sessionId); });
            }
        } catch (e) { /* ignore — view API varies across epub.js versions */ }
    }

    // --- Contents, bookmarks, highlights, reading prefs -----------------------------------

    function hrefFile(href) {
        if (!href) return '';
        var path = String(href).split('#')[0];
        var parts = path.split('/');
        return parts[parts.length - 1] || path;
    }

    function chapterForHref(href) {
        var file = hrefFile(href);
        if (!file) return '';
        var items = state.toc || [];
        for (var i = 0; i < items.length; i++) {
            if (hrefFile(items[i].href) === file) return items[i].label || '';
        }
        return '';
    }

    function chapterForPdfPage(page) {
        var label = '';
        (state.toc || []).forEach(function (item) {
            var n = parseInt(item.href, 10);
            if (!isNaN(n) && n <= page) label = item.label || '';
        });
        return label;
    }

    function flattenToc(items, depth, out) {
        out = out || [];
        (items || []).forEach(function (item) {
            var label = String(item.label || '').replace(/\s+/g, ' ').trim();
            if (label && item.href) out.push({ label: label, href: item.href, depth: depth });
            var kids = item.subitems || item.children || [];
            if (kids.length) flattenToc(kids, depth + 1, out);
        });
        return out;
    }

    async function flattenPdfOutline(items, depth, out) {
        out = out || [];
        if (!items || !state.pdfDoc) return out;
        for (var i = 0; i < items.length; i++) {
            var item = items[i];
            var page = null;
            try {
                if (item.dest) {
                    var dest = typeof item.dest === 'string' ? await state.pdfDoc.getDestination(item.dest) : item.dest;
                    if (dest && dest[0]) page = (await state.pdfDoc.getPageIndex(dest[0])) + 1;
                }
            } catch (e) { /* dangling outline destinations are common */ }
            var label = String(item.title || '').replace(/\s+/g, ' ').trim();
            if (label && page) out.push({ label: label, href: String(page), depth: depth });
            if (item.items && item.items.length) await flattenPdfOutline(item.items, depth + 1, out);
        }
        return out;
    }

    async function loadToc() {
        try {
            if (state.epub) {
                await state.epub.ready;
                var nav = await state.epub.loaded.navigation;
                state.toc = flattenToc(nav && nav.toc ? nav.toc : [], 0, []);
                state.currentChapter = chapterForHref(state.currentHref);
            } else if (state.pdfDoc) {
                var outline = await state.pdfDoc.getOutline();
                state.toc = await flattenPdfOutline(outline || [], 0, []);
                state.currentChapter = chapterForPdfPage(state.pdfCurrentPage || 1);
                state.currentHref = String(state.pdfCurrentPage || 1);
            }
        } catch (err) {
            console.warn('toc', err);
            state.toc = state.toc || [];
        }
        return state.toc || [];
    }

    function compareCfi(a, b) {
        try {
            var Ctor = window.ePub && window.ePub.CFI;
            if (!Ctor) return null;
            if (!state.cfiHelper) state.cfiHelper = new Ctor();
            return state.cfiHelper.compare(a, b);
        } catch (e) {
            return null;
        }
    }

    function cfiAnchor(cfi) {
        if (!cfi) return '';
        return String(cfi).replace(/\[[^\]]*\]/g, '').replace(/:\d+/g, '');
    }

    function cfiInCurrentSpread(cfi) {
        if (!cfi) return false;
        if (state.currentCfi && (cfi === state.currentCfi || cfiAnchor(cfi) === cfiAnchor(state.currentCfi))) return true;
        var loc = state.rendition && state.rendition.location;
        var start = loc && loc.start && loc.start.cfi;
        var end = loc && loc.end && loc.end.cfi ? loc.end.cfi : start;
        if (start && (cfi === start || cfiAnchor(cfi) === cfiAnchor(start))) return true;
        if (end && (cfi === end || cfiAnchor(cfi) === cfiAnchor(end))) return true;
        if (!start) return false;
        var afterStart = compareCfi(cfi, start);
        var beforeEnd = end ? compareCfi(cfi, end) : 0;
        if (afterStart == null || beforeEnd == null) return false;
        return afterStart >= 0 && beforeEnd <= 0;
    }

    function readerIsNarrow() {
        return window.matchMedia('(max-width: 768px)').matches;
    }

    function pdfPagePadding() {
        return readerIsNarrow() ? { x: 0, y: 0 } : { x: 32, y: 28 };
    }

    function asList(items, args) {
        if (Array.isArray(items)) return items;
        if (args && args.length > 1) return Array.prototype.slice.call(args);
        if (items && typeof items === 'object') return [items];
        return [];
    }

    function routeReaderKey(ev) {
        if (!ev || ev.shiftKey || ev.altKey || ev.ctrlKey || ev.metaKey) return false;
        if (!document.querySelector('.reader-shell')) return false;
        var target = ev.target;
        var tag = target && target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)) return false;
        var prev = ev.key === 'ArrowLeft' || ev.key === 'PageUp';
        var next = ev.key === 'ArrowRight' || ev.key === 'PageDown';
        var home = ev.key === 'Home';
        if (!prev && !next && !home) return false;
        if (state.rendition) {
            if (prev) shelfwardenReader.prevPage();
            else if (next) shelfwardenReader.nextPage();
            else shelfwardenReader.firstEpubPage();
            return true;
        }
        if (state.pdfDoc) {
            if (prev) shelfwardenReader.prevPdfPage();
            else if (next) shelfwardenReader.nextPdfPage();
            else shelfwardenReader.gotoPdfPage(1);
            return true;
        }
        return false;
    }

    function focusReadingSurface() {
        [40, 200].forEach(function (delayMs) {
            setTimeout(function () {
                var active = document.activeElement;
                var tag = active && active.tagName;
                if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (active && active.isContentEditable)) return;
                if (active && active.closest && active.closest('.reader-panel, .reader-note-dialog')) return;
                try {
                    if (state.rendition && typeof state.rendition.getContents === 'function') {
                        var list = state.rendition.getContents() || [];
                        for (var i = 0; i < list.length; i++) {
                            var doc = list[i] && list[i].document;
                            if (!doc || !doc.body) continue;
                            if (!doc.body.hasAttribute('tabindex')) doc.body.setAttribute('tabindex', '-1');
                            doc.body.focus({ preventScroll: true });
                            return;
                        }
                    }
                    var host = document.getElementById('pdf-viewer') || document.getElementById('epub-viewer');
                    if (host) host.focus({ preventScroll: true });
                } catch (e) { /* the surface may already be gone */ }
            }, delayMs);
        });
    }

    function installReaderKeyRouter() {
        if (state.keyRouterInstalled) return;
        state.keyRouterInstalled = true;
        window.addEventListener('keydown', function (ev) {
            if (!routeReaderKey(ev)) return;
            ev.preventDefault();
        });
    }

    function visibleBookmarkId() {
        var marks = state.bookmarkSpots || [];
        if (state.rendition) {
            for (var i = 0; i < marks.length; i++) {
                if (marks[i].location && cfiInCurrentSpread(marks[i].location)) return marks[i].id;
            }
            return 0;
        }
        if (state.pdfDoc) {
            for (var j = 0; j < marks.length; j++) {
                if (Number(marks[j].page) === Number(state.pdfCurrentPage)) return marks[j].id;
            }
        }
        return 0;
    }

    function notifyPlace(force) {
        var chapter = state.currentChapter || '';
        var href = state.currentHref || '';
        var bm = visibleBookmarkId();
        if (!force && chapter === state.sentChapter && href === state.sentHref && bm === state.sentBookmark) return;
        state.sentChapter = chapter;
        state.sentHref = href;
        state.sentBookmark = bm;
        var dotnet = state.dotnetRef || state.pdfDotnetRef;
        if (!dotnet) return;
        dotnet.invokeMethodAsync('OnPlace', chapter, href, bm).catch(function () { });
    }

    function clipExcerpt(text) {
        text = String(text || '').replace(/\s+/g, ' ').trim();
        if (text.length > 280) text = text.slice(0, 277) + '…';
        return text;
    }

    function visibleExcerpt() {
        if (state.rendition && typeof state.rendition.getContents === 'function') {
            var text = '';
            try {
                state.rendition.getContents().forEach(function (c) {
                    if (c.document && c.document.body) text += ' ' + (c.document.body.innerText || '');
                });
            } catch (e) {
                return '';
            }
            return clipExcerpt(text);
        }
        if (state.pdfDoc && state.pdfPageElements) {
            var wrapper = state.pdfPageElements.get(state.pdfCurrentPage);
            var layer = wrapper && wrapper.querySelector('.pdf-text-layer');
            return layer ? clipExcerpt(layer.innerText || '') : '';
        }
        return '';
    }

    function readerLabel(key, fallback) {
        return (state.labels && state.labels[key]) || fallback;
    }

    function toast(message) {
        if (!message) return;
        var el = document.getElementById('reader-toast');
        if (!el) {
            el = document.createElement('div');
            el.id = 'reader-toast';
            el.className = 'reader-toast';
            el.setAttribute('role', 'status');
            document.body.appendChild(el);
        }
        el.textContent = message;
        el.classList.add('on');
        if (state.toastTimer) clearTimeout(state.toastTimer);
        state.toastTimer = setTimeout(function () { el.classList.remove('on'); }, 1600);
    }

    function highlightText(id) {
        var found = '';
        (state.highlights || []).forEach(function (h) {
            if (h.id === id) found = h.text || '';
        });
        return found;
    }

    function ensureSelbar() {
        var bar = document.getElementById('reader-selbar');
        if (bar) return bar;
        bar = document.createElement('div');
        bar.id = 'reader-selbar';
        bar.className = 'reader-selbar';
        bar.setAttribute('role', 'toolbar');
        bar.addEventListener('mousedown', function (ev) { ev.preventDefault(); });
        bar.innerHTML =
            '<button type="button" data-act="highlight"><i class="bi bi-highlighter"></i><span></span></button>' +
            '<button type="button" data-act="delete" class="is-danger"><i class="bi bi-trash"></i><span></span></button>' +
            '<button type="button" data-act="copy"><i class="bi bi-copy"></i><span></span></button>' +
            '<button type="button" data-act="note"><i class="bi bi-chat-left-text"></i><span></span></button>';
        document.body.appendChild(bar);
        bar.addEventListener('click', onSelbarClick);
        return bar;
    }

    function refreshSelbarLabels() {
        var bar = document.getElementById('reader-selbar');
        if (!bar) return;
        var map = {
            highlight: readerLabel('highlight', 'Highlight'),
            delete: readerLabel('deleteHighlight', 'Delete highlight'),
            copy: readerLabel('copy', 'Copy'),
            note: readerLabel('note', 'Note'),
        };
        bar.querySelectorAll('button').forEach(function (btn) {
            var span = btn.querySelector('span');
            if (span) span.textContent = map[btn.getAttribute('data-act')] || '';
        });
    }

    function showSelbar(x, y, existing) {
        var bar = ensureSelbar();
        refreshSelbarLabels();
        bar.querySelector('[data-act="highlight"]').style.display = existing ? 'none' : '';
        bar.querySelector('[data-act="delete"]').style.display = existing ? '' : 'none';
        bar.classList.add('on');
        var rect = bar.getBoundingClientRect();
        var left = Math.max(8, Math.min(x - rect.width / 2, window.innerWidth - rect.width - 8));
        var top = y - rect.height - 12;
        if (top < 8) top = y + 16;
        bar.style.left = left + 'px';
        bar.style.top = top + 'px';
    }

    function hideSelbar() {
        var bar = document.getElementById('reader-selbar');
        if (bar) bar.classList.remove('on');
        state.pendingSelection = null;
        state.selHighlightId = 0;
    }

    async function onSelbarClick(ev) {
        var btn = ev.target.closest ? ev.target.closest('button') : null;
        if (!btn) return;
        var act = btn.getAttribute('data-act');
        var dotnet = state.dotnetRef || state.pdfDotnetRef;
        if (act === 'copy') {
            var text = state.selHighlightId ? highlightText(state.selHighlightId) : (state.pendingSelection && state.pendingSelection.text);
            hideSelbar();
            if (text) {
                try {
                    await navigator.clipboard.writeText(text);
                    toast(readerLabel('copied', 'Copied'));
                } catch (e) { /* clipboard can be denied */ }
            }
            return;
        }
        if (act === 'highlight' && state.pendingSelection && dotnet) {
            var sel = state.pendingSelection;
            hideSelbar();
            try {
                await dotnet.invokeMethodAsync('OnCreateHighlight', sel.text, sel.location, sel.page, sel.chapter || null, false);
            } catch (e) { console.warn('highlight', e); }
            return;
        }
        if (act === 'note') {
            if (state.selHighlightId && dotnet) {
                var id = state.selHighlightId;
                hideSelbar();
                try { await dotnet.invokeMethodAsync('OnEditHighlightNote', id); } catch (e) { }
            } else if (state.pendingSelection && dotnet) {
                var pending = state.pendingSelection;
                hideSelbar();
                try {
                    await dotnet.invokeMethodAsync('OnCreateHighlight', pending.text, pending.location, pending.page, pending.chapter || null, true);
                } catch (e) { console.warn('note', e); }
            }
            return;
        }
        if (act === 'delete' && state.selHighlightId && dotnet) {
            var del = state.selHighlightId;
            hideSelbar();
            try { await dotnet.invokeMethodAsync('OnDeleteHighlight', del); } catch (e) { }
        }
    }

    function pointFromEvent(ev) {
        var ox = 0;
        var oy = 0;
        if (ev && ev.view && ev.view.frameElement) {
            var fr = ev.view.frameElement.getBoundingClientRect();
            ox = fr.left;
            oy = fr.top;
        }
        return { x: ox + ((ev && ev.clientX) || 0), y: oy + ((ev && ev.clientY) || 0) };
    }

    function attachEpubSelection(contents, sessionId) {
        if (!contents || !contents.document || contents.document.documentElement.dataset.swSelect) return;
        contents.document.documentElement.dataset.swSelect = '1';
        contents.document.addEventListener('mouseup', function () {
            setTimeout(function () { captureEpubSelection(contents, sessionId); }, 10);
        });
        contents.document.addEventListener('keydown', function (ev) {
            if (ev.key === 'Escape') hideSelbar();
            if (!routeReaderKey(ev)) return;
            ev.preventDefault();
        });
        contents.document.addEventListener('click', function (ev) {
            var sel = contents.window.getSelection();
            if (sel && !sel.isCollapsed) return;
            if (ev.target && ev.target.closest && ev.target.closest('a, .sw-hl, .epubjs-hl')) return;
            var w = contents.document.documentElement.clientWidth || 1;
            if (ev.clientX < w * 0.18) shelfwardenReader.prevPage();
            else if (ev.clientX > w * 0.82) shelfwardenReader.nextPage();
        });
    }

    function captureEpubSelection(contents, sessionId) {
        if (sessionId !== state.epubSessionId || !contents || !contents.window) return;
        var sel = contents.window.getSelection();
        if (!sel || sel.isCollapsed) return;
        var text = String(sel.toString() || '').replace(/\s+/g, ' ').trim();
        if (!text) return;
        if (text.length > 4000) text = text.slice(0, 4000);
        var cfi = null;
        try { cfi = contents.cfiFromRange(sel.getRangeAt(0)); } catch (e) { return; }
        if (!cfi) return;
        var rect = sel.getRangeAt(0).getBoundingClientRect();
        var frame = contents.document.defaultView && contents.document.defaultView.frameElement;
        var ox = 0;
        var oy = 0;
        if (frame) {
            var fr = frame.getBoundingClientRect();
            ox = fr.left;
            oy = fr.top;
        }
        state.pendingSelection = { text: text, location: cfi, page: null, chapter: state.currentChapter || '' };
        state.selHighlightId = 0;
        showSelbar(ox + rect.left + rect.width / 2, oy + rect.top, false);
    }

    function highlightFill() {
        return readPrefs().theme === 'dark' ? '#c6a15a' : '#e2b340';
    }

    function paintEpubHighlights() {
        var r = state.rendition;
        if (!r || !r.annotations) return;
        (state.appliedCfis || []).forEach(function (cfi) {
            try { r.annotations.remove(cfi, 'highlight'); } catch (e) { }
        });
        state.appliedCfis = [];
        var fill = highlightFill();
        var blend = readPrefs().theme === 'dark' ? 'normal' : 'multiply';
        (state.highlights || []).forEach(function (h) {
            if (!h.location || String(h.location).indexOf('epubcfi') < 0) return;
            try {
                r.annotations.highlight(h.location, { id: h.id }, function (ev) {
                    if (ev) {
                        if (ev.preventDefault) ev.preventDefault();
                        if (ev.stopPropagation) ev.stopPropagation();
                    }
                    var pt = pointFromEvent(ev);
                    state.pendingSelection = null;
                    state.selHighlightId = h.id;
                    showSelbar(pt.x, pt.y, true);
                }, 'sw-hl', { fill: fill, 'fill-opacity': '0.45', 'mix-blend-mode': blend });
                state.appliedCfis.push(h.location);
            } catch (err) {
                console.warn('highlight', err);
            }
        });
    }

    function offsetWithin(span, node, offset) {
        if (!span) return 0;
        if (node === span) {
            var count = 0;
            var children = span.childNodes;
            for (var i = 0; i < offset && i < children.length; i++) count += children[i].textContent.length;
            return count;
        }
        var walked = 0;
        var walker = span.ownerDocument.createTreeWalker(span, NodeFilter.SHOW_TEXT);
        var current;
        while ((current = walker.nextNode())) {
            if (current === node) return walked + offset;
            walked += current.textContent.length;
        }
        return walked;
    }

    function markPdfRanges(spans, ranges) {
        var cursor = 0;
        spans.forEach(function (span) {
            var raw = span.dataset.raw || '';
            var spanStart = cursor;
            var spanEnd = cursor + raw.length;
            cursor = spanEnd;
            var local = ranges.filter(function (range) {
                return range.end > spanStart && range.start < spanEnd;
            }).map(function (range) {
                return {
                    from: Math.max(0, range.start - spanStart),
                    to: Math.min(raw.length, range.end - spanStart),
                    id: range.id,
                };
            }).sort(function (a, b) { return a.from - b.from; });
            if (!local.length) {
                span.textContent = raw;
                return;
            }
            span.textContent = '';
            var pos = 0;
            local.forEach(function (piece) {
                if (piece.from < pos) return;
                if (piece.from > pos) span.appendChild(document.createTextNode(raw.slice(pos, piece.from)));
                var mark = document.createElement('mark');
                mark.textContent = raw.slice(piece.from, piece.to);
                if (piece.search) {
                    mark.className = 'sw-search';
                } else {
                    mark.dataset.highlightId = String(piece.id);
                    mark.addEventListener('click', function (ev) {
                        ev.preventDefault();
                        ev.stopPropagation();
                        state.pendingSelection = null;
                        state.selHighlightId = piece.id;
                        showSelbar(ev.clientX, ev.clientY, true);
                    });
                }
                span.appendChild(mark);
                pos = piece.to;
            });
            if (pos < raw.length) span.appendChild(document.createTextNode(raw.slice(pos)));
        });
    }

    function paintPdfPageHighlights(pageWrapper) {
        var layer = pageWrapper.querySelector('.pdf-text-layer');
        if (!layer) return;
        var pageNum = parseInt(pageWrapper.dataset.page, 10);
        var spans = Array.prototype.slice.call(layer.querySelectorAll('span'));
        var full = spans.map(function (span) { return span.dataset.raw || ''; }).join('');
        var ranges = [];
        (state.highlights || []).forEach(function (h) {
            if (h.page !== pageNum || !h.text) return;
            var needle = String(h.text);
            var at = parseInt(h.location, 10);
            if (isNaN(at) || full.slice(at, at + needle.length) !== needle) at = full.indexOf(needle);
            if (at < 0) return;
            ranges.push({ start: at, end: at + needle.length, id: h.id });
        });
        var query = state.searchQuery || '';
        if (query) {
            var lower = full.toLowerCase();
            var nq = query.toLowerCase();
            var from = 0;
            while (ranges.length < 120) {
                var found = lower.indexOf(nq, from);
                if (found < 0) break;
                ranges.push({ start: found, end: found + query.length, search: true });
                from = found + query.length;
            }
        }
        markPdfRanges(spans, ranges);
    }

    async function buildPdfTextLayer(page, pageWrapper, cssViewport) {
        var old = pageWrapper.querySelector('.pdf-text-layer');
        if (old) old.remove();
        var textContent;
        try { textContent = await page.getTextContent(); } catch (e) { return; }
        if (!textContent || !textContent.items || !window.pdfjsLib || !window.pdfjsLib.Util) return;
        var layer = document.createElement('div');
        layer.className = 'pdf-text-layer';
        layer.style.width = cssViewport.width + 'px';
        layer.style.height = cssViewport.height + 'px';
        var items = textContent.items;
        var cursor = 0;
        for (var i = 0; i < items.length; i++) {
            var item = items[i];
            if (!item.str) continue;
            var tx = window.pdfjsLib.Util.transform(cssViewport.transform, item.transform);
            var fontHeight = Math.hypot(tx[2], tx[3]) || 12;
            var text = item.str;
            var next = items[i + 1];
            if (next && next.str && !/\s$/.test(text) && !/^\s/.test(next.str)) {
                var gap = next.transform[4] - (item.transform[4] + (item.width || 0));
                if (gap > 1.5 || item.hasEOL) text += ' ';
            } else if (item.hasEOL && !/\s$/.test(text)) {
                text += ' ';
            }
            var span = document.createElement('span');
            span.dataset.raw = text;
            span.dataset.start = String(cursor);
            span.textContent = text;
            span.style.left = tx[4] + 'px';
            span.style.top = (tx[5] - fontHeight) + 'px';
            span.style.fontSize = fontHeight + 'px';
            span.style.fontFamily = 'sans-serif';
            layer.appendChild(span);
            cursor += text.length;
        }
        pageWrapper.appendChild(layer);
        paintPdfPageHighlights(pageWrapper);
    }

    function capturePdfSelection() {
        var sel = window.getSelection();
        if (!sel || sel.isCollapsed || !state.pdfContainer) return;
        var pageWrapper = null;
        state.pdfPageElements.forEach(function (wrapper) {
            if (wrapper.contains(sel.anchorNode)) pageWrapper = wrapper;
        });
        if (!pageWrapper) return;
        var layer = pageWrapper.querySelector('.pdf-text-layer');
        if (!layer || !layer.contains(sel.anchorNode)) return;
        var spans = Array.prototype.slice.call(layer.querySelectorAll('span'));
        var start = null;
        var end = null;
        spans.forEach(function (span) {
            var base = parseInt(span.dataset.start, 10) || 0;
            if (span.contains(sel.anchorNode)) start = base + offsetWithin(span, sel.anchorNode, sel.anchorOffset);
            if (span.contains(sel.focusNode)) end = base + offsetWithin(span, sel.focusNode, sel.focusOffset);
        });
        if (start == null || end == null) return;
        if (end < start) {
            var swap = start;
            start = end;
            end = swap;
        }
        var full = spans.map(function (span) { return span.dataset.raw || ''; }).join('');
        var raw = full.slice(start, end);
        var lead = raw.length - raw.trimStart().length;
        var text = raw.trim();
        if (!text) return;
        if (text.length > 4000) text = text.slice(0, 4000);
        var rect = sel.getRangeAt(0).getBoundingClientRect();
        state.pendingSelection = {
            text: text,
            location: String(start + lead),
            page: parseInt(pageWrapper.dataset.page, 10),
            chapter: state.currentChapter || '',
        };
        state.selHighlightId = 0;
        showSelbar(rect.left + rect.width / 2, rect.top, false);
    }

    function paintPdfHighlights() {
        if (!state.pdfPageElements) return;
        state.pdfPageElements.forEach(function (wrapper) { paintPdfPageHighlights(wrapper); });
    }

    function remountEpub() {
        var url = state.epubUrl;
        var ref = state.dotnetRef;
        var cfi = state.currentCfi;
        var id = state.epubContainerId;
        if (!url || !id || !ref) return;
        epubMountChain = epubMountChain.then(function () {
            return shelfwardenReader._mountEpubAsync(id, url, ref, cfi);
        });
    }

    function setReadingPrefs(partial) {
        var prev = readPrefs();
        writePrefs(Object.assign({}, prev, partial || {}));
        var next = readPrefs();
        var layoutChanged = !!prev.scroll !== !!next.scroll || !!prev.twoUp !== !!next.twoUp;
        applyChromeTheme(next.theme);
        applyReaderLayoutPrefs(next);
        state.epubFontScale = next.fontScale;
        if (state.rendition) {
            if (layoutChanged) {
                remountEpub();
            } else {
                applyEpubTypography();
                applyEpubReaderTheme();
                if (prev.theme !== next.theme) paintEpubHighlights();
            }
        } else if (state.pdfDoc) {
            setPdfUserScale(next.fontScale);
        }
    }

    var SEARCH_HIT_CAP = 100;

    function normalizeForSearch(text) {
        var out = '';
        var map = [];
        var pendingSpace = false;
        for (var i = 0; i < text.length; i++) {
            if (/\s/.test(text.charAt(i))) {
                pendingSpace = out.length > 0;
                continue;
            }
            if (pendingSpace) {
                map.push(i);
                out += ' ';
                pendingSpace = false;
            }
            map.push(i);
            out += text.charAt(i);
        }
        return { text: out, map: map };
    }

    function excerptAround(text, at, len) {
        var start = Math.max(0, at - 70);
        var end = Math.min(text.length, at + len + 80);
        var slice = text.slice(start, end).replace(/\s+/g, ' ').trim();
        if (start > 0) slice = '\u2026' + slice;
        if (end < text.length) slice += '\u2026';
        return slice;
    }

    function textNodesIn(root) {
        var doc = root.ownerDocument;
        var walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
            acceptNode: function (node) {
                var parent = node.parentElement;
                if (!parent || !node.textContent) return NodeFilter.FILTER_REJECT;
                var tag = parent.tagName;
                if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return NodeFilter.FILTER_REJECT;
                return NodeFilter.FILTER_ACCEPT;
            },
        });
        var nodes = [];
        var current;
        while ((current = walker.nextNode())) nodes.push(current);
        return nodes;
    }

    function rawTextMap(root) {
        var nodes = textNodesIn(root);
        var parts = [];
        var spans = [];
        var offset = 0;
        nodes.forEach(function (node) {
            var text = node.textContent || '';
            spans.push({ node: node, start: offset, end: offset + text.length });
            parts.push(text);
            offset += text.length;
        });
        return { text: parts.join(''), spans: spans };
    }

    function spanAt(spans, index) {
        var lo = 0;
        var hi = spans.length - 1;
        while (lo <= hi) {
            var mid = (lo + hi) >> 1;
            var span = spans[mid];
            if (index < span.start) hi = mid - 1;
            else if (index >= span.end) lo = mid + 1;
            else return span;
        }
        return null;
    }

    function stripMarkup(xml) {
        return String(xml || '')
            .replace(/<script[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style[\s\S]*?<\/style>/gi, ' ')
            .replace(/<[^>]+>/g, '')
            .replace(/&nbsp;|&#160;/gi, ' ')
            .replace(/&amp;/gi, '&')
            .replace(/&lt;/gi, '<')
            .replace(/&gt;/gi, '>')
            .replace(/&#(\d+);/g, function (_, n) { return String.fromCharCode(parseInt(n, 10)); });
    }

    function sectionLooksLikeHtml(section) {
        var path = String((section && (section.canonical || section.href)) || '').split('#')[0].toLowerCase();
        return path.endsWith('.xhtml') || path.endsWith('.html') || path.endsWith('.htm');
    }

    /** Read the chapter as text from the zip. Avoids parsing chapters that cannot match. */
    async function sectionSearchText(book, section) {
        var archive = book && book.archive;
        var href = section && (section.href || section.canonical);
        if (!archive || typeof archive.getText !== 'function' || !href || typeof book.resolve !== 'function') return null;
        var paths = [];
        try { paths.push(book.resolve(href)); } catch (e) { }
        if (section.canonical) paths.push(section.canonical);
        if (href.charAt(0) !== '/') paths.push('/' + href);
        for (var i = 0; i < paths.length; i++) {
            if (!paths[i]) continue;
            try {
                var xml = await archive.getText(paths[i]);
                if (typeof xml === 'string') return stripMarkup(xml);
            } catch (e) { /* try the next path */ }
        }
        return null;
    }

    function plainContains(text, query) {
        if (!text) return false;
        return normalizeForSearch(text).text.toLowerCase().indexOf(query.toLowerCase()) >= 0;
    }

    function hitsInRoot(root, query, cfiFromRange, cap) {
        var packed = rawTextMap(root);
        var normalized = normalizeForSearch(packed.text);
        var hay = normalized.text.toLowerCase();
        var needle = query.toLowerCase();
        var hits = [];
        var from = 0;
        var doc = root.ownerDocument;
        while (hits.length < cap) {
            var at = hay.indexOf(needle, from);
            if (at < 0) break;
            var normEnd = at + needle.length;
            var rawStart = normalized.map[at];
            var rawEnd = normalized.map[normEnd - 1] + 1;
            var startSpan = spanAt(packed.spans, rawStart);
            var endSpan = spanAt(packed.spans, Math.max(rawStart, rawEnd - 1));
            var cfi = null;
            if (startSpan && endSpan && cfiFromRange) {
                try {
                    var range = doc.createRange();
                    range.setStart(startSpan.node, rawStart - startSpan.start);
                    range.setEnd(endSpan.node, rawEnd - endSpan.start);
                    cfi = cfiFromRange(range);
                } catch (e) { /* a range that crosses an odd node is skipped */ }
            }
            hits.push({
                excerpt: excerptAround(normalized.text, at, needle.length),
                cfi: cfi,
            });
            from = at + Math.max(1, needle.length);
        }
        return hits;
    }

    function paintEpubSearch(contents) {
        if (!contents || !contents.document || !contents.window) return;
        var win = contents.window;
        var css = win.CSS;
        if (!css || !css.highlights || typeof win.Highlight !== 'function') return;
        var query = (state.searchQuery || '').trim();
        if (!query) {
            try { css.highlights.delete('sw-search'); } catch (e) { }
            return;
        }
        var root = contents.document.body || contents.document.documentElement;
        if (!root) return;
        var packed = rawTextMap(root);
        var normalized = normalizeForSearch(packed.text);
        var hay = normalized.text.toLowerCase();
        var needle = query.toLowerCase();
        var ranges = [];
        var from = 0;
        var doc = contents.document;
        while (ranges.length < 80) {
            var at = hay.indexOf(needle, from);
            if (at < 0) break;
            var normEnd = at + needle.length;
            var rawStart = normalized.map[at];
            var rawEnd = normalized.map[normEnd - 1] + 1;
            var startSpan = spanAt(packed.spans, rawStart);
            var endSpan = spanAt(packed.spans, Math.max(rawStart, rawEnd - 1));
            if (startSpan && endSpan) {
                try {
                    var range = doc.createRange();
                    range.setStart(startSpan.node, rawStart - startSpan.start);
                    range.setEnd(endSpan.node, rawEnd - endSpan.start);
                    ranges.push(range);
                } catch (e) { }
            }
            from = at + Math.max(1, needle.length);
        }
        try {
            if (!ranges.length) {
                css.highlights.delete('sw-search');
            } else {
                var highlight = new win.Highlight(ranges[0]);
                for (var r = 1; r < ranges.length; r++) highlight.add(ranges[r]);
                css.highlights.set('sw-search', highlight);
            }
        } catch (e) { /* Highlight API missing or rejected the ranges */ }
    }

    function paintOpenEpubSearch() {
        var rendition = state.rendition;
        if (!rendition || typeof rendition.getContents !== 'function') return;
        try {
            rendition.getContents().forEach(paintEpubSearch);
        } catch (e) { }
    }

    function sectionIsCurrent(section) {
        var href = section && (section.href || section.canonical) || '';
        return hrefFile(href) !== '' && hrefFile(href) === hrefFile(state.currentHref);
    }

    async function searchEpubBook(query, gen) {
        var book = state.epub;
        var spine = book && book.spine;
        var items = spine && spine.spineItems ? spine.spineItems : [];
        var hits = [];
        var truncated = false;
        for (var i = 0; i < items.length; i++) {
            if (gen !== state.searchGen) return { cancelled: true, hits: [], truncated: false };
            if (hits.length >= SEARCH_HIT_CAP) {
                truncated = true;
                break;
            }
            var section = items[i];
            if (!section || section.linear === false || !sectionLooksLikeHtml(section)) continue;
            var plain = await sectionSearchText(book, section);
            if (gen !== state.searchGen) return { cancelled: true, hits: [], truncated: false };
            if (plain != null && !plainContains(plain, query)) continue;
            try {
                await section.load(book.load.bind(book));
                if (gen !== state.searchGen) return { cancelled: true, hits: [], truncated: false };
                var root = section.document && (section.document.body || section.document.documentElement);
                if (root) {
                    var found = hitsInRoot(root, query, function (range) {
                        return section.cfiFromRange(range);
                    }, SEARCH_HIT_CAP - hits.length);
                    var chapter = chapterForHref(section.href || '');
                    var href = section.href || null;
                    found.forEach(function (hit) {
                        hits.push({
                            excerpt: hit.excerpt,
                            chapter: chapter,
                            cfi: hit.cfi,
                            href: href,
                            page: null,
                        });
                    });
                }
            } catch (err) {
                console.warn('EPUB search section', err);
            } finally {
                if (!sectionIsCurrent(section)) {
                    try { section.unload(); } catch (e) { }
                }
            }
        }
        if (hits.length > SEARCH_HIT_CAP) hits.length = SEARCH_HIT_CAP;
        if (hits.length >= SEARCH_HIT_CAP) truncated = true;
        return { cancelled: false, hits: hits.slice(0, SEARCH_HIT_CAP), truncated: truncated };
    }

    async function pdfPagePlainText(page) {
        var content = await page.getTextContent();
        var items = content && content.items ? content.items : [];
        var parts = [];
        for (var i = 0; i < items.length; i++) {
            var item = items[i];
            if (!item || !item.str) continue;
            var text = item.str;
            var next = items[i + 1];
            if (next && next.str && !/\s$/.test(text) && !/^\s/.test(next.str)) {
                var gap = next.transform && item.transform
                    ? next.transform[4] - (item.transform[4] + (item.width || 0))
                    : 2;
                if (gap > 1.5 || item.hasEOL) text += ' ';
            } else if (item.hasEOL && !/\s$/.test(text)) {
                text += ' ';
            }
            parts.push(text);
        }
        return parts.join('');
    }

    async function probePdfText() {
        var doc = state.pdfDoc;
        if (!doc) return false;
        var count = doc.numPages || 0;
        if (count < 1) return false;
        var samples = Math.min(count, 8);
        var letters = 0;
        for (var i = 0; i < samples; i++) {
            var pageNo = samples === 1 ? 1 : Math.round(i * (count - 1) / (samples - 1)) + 1;
            try {
                var page = await doc.getPage(pageNo);
                var text = await pdfPagePlainText(page);
                var found = text.match(/[\p{L}\p{N}]/gu);
                letters += found ? found.length : 0;
                if (letters >= 40) return true;
            } catch (e) { /* a page that will not parse does not make the book searchable */ }
        }
        return letters >= 40;
    }

    async function searchPdfBook(query, gen) {
        var doc = state.pdfDoc;
        var hits = [];
        var truncated = false;
        var needle = query.toLowerCase();
        for (var pageNo = 1; pageNo <= doc.numPages; pageNo++) {
            if (gen !== state.searchGen) return { cancelled: true, hits: [], truncated: false };
            try {
                var page = await doc.getPage(pageNo);
                var text = await pdfPagePlainText(page);
                var normalized = normalizeForSearch(text);
                var hay = normalized.text.toLowerCase();
                var from = 0;
                var chapter = chapterForPdfPage(pageNo);
                while (hits.length < SEARCH_HIT_CAP) {
                    var at = hay.indexOf(needle, from);
                    if (at < 0) break;
                    hits.push({
                        excerpt: excerptAround(normalized.text, at, needle.length),
                        chapter: chapter,
                        cfi: null,
                        page: pageNo,
                    });
                    from = at + Math.max(1, needle.length);
                }
            } catch (err) {
                console.warn('PDF search page', pageNo, err);
            }
            if (hits.length >= SEARCH_HIT_CAP) {
                truncated = true;
                break;
            }
            if (pageNo % 8 === 0) await delay(0);
        }
        return { cancelled: false, hits: hits, truncated: truncated };
    }

    function clearSearchPaint() {
        state.searchQuery = '';
        paintOpenEpubSearch();
        if (state.pdfDoc) paintPdfHighlights();
    }

    // --- Public API (Blazor invokes these) ------------------------------------------------

    window.shelfwardenReader = {
        mountEpub: function (containerId, url, dotnetRef, resumeCfi) {
            var self = this;
            epubMountChain = epubMountChain.then(function () {
                return self._mountEpubAsync(containerId, url, dotnetRef, resumeCfi);
            });
            return epubMountChain;
        },

        _mountEpubAsync: async function (containerId, url, dotnetRef, resumeCfi) {
            await ensureEpubJsLoaded();
            this.disposeEpub();
            var sessionId = state.epubSessionId;

            var mountGate = createEpubMountGate();
            state.epubMountGate = mountGate;

            state.dotnetRef = dotnetRef;
            state.epubContainerId = containerId;
            state.epubUrl = url;
            state.epubLocationsReady = false;
            var prefs = readPrefs();
            state.epubFontScale = prefs.fontScale;
            applyChromeTheme(prefs.theme);
            applyReaderLayoutPrefs(prefs);

            var host = document.getElementById(containerId);
            if (host) {
                host.innerHTML = '';
            }
            try {
                state.epub = window.ePub(url, { openAs: 'epub' });
                state.rendition = state.epub.renderTo(containerId, {
                    width: '100%',
                    height: '100%',
                    manager: 'default',
                    flow: prefs.scroll ? 'scrolled-doc' : 'paginated',
                    spread: prefs.twoUp && !prefs.scroll ? 'auto' : 'none',
                });

                installEpubRelocatedHandler(sessionId);
                installEpubReaderThemeHook(sessionId);

                await state.epub.ready;
                if (sessionId !== state.epubSessionId) return;

                if (state.rendition.started && typeof state.rendition.started.then === 'function') {
                    await state.rendition.started;
                }
                if (sessionId !== state.epubSessionId) return;

                await state.rendition.display(resumeCfi || undefined);
                if (sessionId !== state.epubSessionId) return;

                await seedEpubProgressAfterMount(sessionId);
                state.epubMountSeedDone = true;

                mountGate.resolve();
                startBackgroundEpubLocationIndex(sessionId);

                await applyEpubTypographyAsync(sessionId);
                if (sessionId !== state.epubSessionId) return;

                attachDocumentZoomInteraction(host);
                installEpubSwipeHandlers(sessionId);
                installEpubReaderThemeHook(sessionId);
                applyEpubReaderTheme();
                applyReaderChromeViewport(true);
                await loadToc();
                paintEpubHighlights();
                notifyPlace(true);
            } finally {
                mountGate.resolve();
            }
        },

        nextPage: function () {
            var sessionId = state.epubSessionId;
            chainEpubRendition(sessionId, 'EPUB next', async function () {
                var r = state.rendition;
                if (!(await whenEpubManagerReady(r, sessionId)) || typeof r.next !== 'function') return;
                var settled = waitForRelocated(r, 900);
                try {
                    await Promise.resolve(r.next());
                } catch (e) {
                    console.warn('EPUB next', e);
                }
                await settled;
                focusReadingSurface();
            });
        },
        prevPage: function () {
            var sessionId = state.epubSessionId;
            chainEpubRendition(sessionId, 'EPUB prev', async function () {
                var r = state.rendition;
                if (!(await whenEpubManagerReady(r, sessionId)) || typeof r.prev !== 'function') return;
                var settled = waitForRelocated(r, 900);
                try {
                    await Promise.resolve(r.prev());
                } catch (e) {
                    console.warn('EPUB prev', e);
                }
                await settled;
                focusReadingSurface();
            });
        },

        /**
         * Returns { cfi, percent } for the EPUB's current spot. Blazor calls this when the
         * user clicks "Bookmark this spot" so we can attach the location server-side.
         */
        getEpubLocation: function () {
            return { cfi: state.currentCfi, percent: state.currentPercent };
        },

        /**
         * Jump the EPUB rendition to the given CFI. Used by the bookmark list when the user
         * clicks an entry. Returns true on success.
         */
        gotoEpub: function (cfi) {
            if (!cfi) return false;
            var sessionId = state.epubSessionId;
            chainEpubRendition(sessionId, 'gotoEpub failed', async function () {
                var r = state.rendition;
                if (!(await whenEpubManagerReady(r, sessionId))) return;
                var settled = waitForRelocated(r, 900);
                try {
                    await Promise.resolve(r.display(cfi));
                } catch (err) {
                    console.warn('gotoEpub failed', err);
                }
                await settled;
            });
            return true;
        },

        /** Jump to the start of the book (first linear spine item). */
        firstEpubPage: function () {
            var sessionId = state.epubSessionId;
            chainEpubRendition(sessionId, 'EPUB first page', async function () {
                var r = state.rendition;
                var book = state.epub;
                if (!(await whenEpubManagerReady(r, sessionId)) || !book || !book.spine) return;
                var href = null;
                var spine = book.spine;
                if (typeof spine.first === 'function') {
                    var sec = spine.first();
                    href = sec && sec.href ? sec.href : null;
                }
                if (!href && spine.get) {
                    var s0 = spine.get(0);
                    href = s0 && s0.href ? s0.href : null;
                }
                if (!href) return;
                var settled = waitForRelocated(r, 900);
                try {
                    await Promise.resolve(r.display(href));
                } catch (e) {
                    console.warn('EPUB first page', e);
                }
                await settled;
                focusReadingSurface();
            });
        },

        disposeEpub: function () {
            reopenEpubMountGate();
            state.epubSessionId += 1;
            state.epubHadFirstProgressPush = false;
            state.epubMountSeedDone = false;
            var containerIdToClear = state.epubContainerId;
            epubRenditionChain = Promise.resolve();

            if (state.pendingProgressTimer) {
                clearTimeout(state.pendingProgressTimer);
                state.pendingProgressTimer = null;
            }
            if (state.rendition) {
                try { state.rendition.destroy(); } catch (e) { }
                state.rendition = null;
            }
            if (state.epub) {
                try { state.epub.destroy(); } catch (e) { }
                state.epub = null;
            }
            state.dotnetRef = null;
            state.epubContainerId = null;
            state.currentCfi = null;
            state.currentPercent = 0;
            state.epubLocationsReady = false;
            state.epubReaderThemeHookInstalled = false;
            state.appliedCfis = [];
            state.searchGen += 1;
            state.searchQuery = '';

            // Rendition leaves iframe(s) behind; stale DOM causes the next unpack to fail
            // (epub.js: this.resources undefined during replaceCss).
            if (containerIdToClear) {
                var host = document.getElementById(containerIdToClear);
                if (host) {
                    delete host.dataset.swZoomGuard;
                    host.innerHTML = '';
                }
            }
            state.epubFontScale = readPrefs().fontScale;
            hideSelbar();
        },

        /**
         * Call when leaving the reader page (after disposeEpub + disposePdf) so the global
         * viewport meta is restored; do not call from individual disposes or in-book navigations
         * would flash the default viewport.
         */
        releaseReaderChromeViewport: function () {
            applyReaderChromeViewport(false);
        },

        /**
         * Mount pdf.js into the given container. Pages are rendered lazily as they scroll into
         * view (cheap on huge PDFs) and the current page is reported back to Blazor whenever
         * it changes so we can persist reading progress and pick the right "current page" for
         * bookmarks. Resumes from `resumePage` if provided.
         */
        mountPdf: async function (containerId, url, dotnetRef, resumePage) {
            await ensurePdfJsLoaded();
            this.disposePdf();

            var container = document.getElementById(containerId);
            if (!container) {
                console.warn('mountPdf: container not found', containerId);
                return { pageCount: 0 };
            }

            state.pdfContainerId = containerId;
            state.pdfContainer = container;
            state.pdfDotnetRef = dotnetRef;
            state.dotnetRef = dotnetRef;
            state.pdfCurrentPage = 1;
            var pdfPrefs = readPrefs();
            state.pdfUserScale = clamp(pdfPrefs.fontScale, PDF_ZOOM_MIN, PDF_ZOOM_MAX);
            applyChromeTheme(pdfPrefs.theme);
            applyReaderLayoutPrefs(pdfPrefs);

            try {
                state.pdfDoc = await window.pdfjsLib.getDocument(url).promise;
            } catch (err) {
                console.warn('mountPdf: failed to load PDF', err);
                container.innerHTML = '<div class="empty-state"><i class="bi bi-file-earmark-x empty-icon"></i><h3>Couldn\'t open this PDF</h3></div>';
                return { pageCount: 0 };
            }

            state.pdfPageCount = state.pdfDoc.numPages;
            buildPdfPagePlaceholders();
            await applyPdfPlaceholderHeights();
            setupPdfObserver();

            if (state.pdfScrollListener && container) {
                container.removeEventListener('scroll', state.pdfScrollListener);
            }
            state.pdfScrollListener = function () {
                schedulePdfScrollSync();
            };
            container.addEventListener('scroll', state.pdfScrollListener, { passive: true });

            // A bookmark clicked before the mount finished is queued in pendingPdfGoto; it takes
            // precedence over the resume position so the jump the user asked for still happens.
            var initialPage = state.pendingPdfGoto || resumePage;
            state.pendingPdfGoto = null;
            if (initialPage && initialPage > 1 && initialPage <= state.pdfPageCount) {
                setTimeout(function () {
                    scrollToPdfPage(initialPage, false);
                }, 0);
            }

            attachDocumentZoomInteraction(container);
            applyReaderChromeViewport(true);
            state.pdfMouseUp = function () { capturePdfSelection(); };
            container.addEventListener('mouseup', state.pdfMouseUp);
            await loadToc();
            notifyPlace(true);

            return { pageCount: state.pdfPageCount };
        },

        /**
         * Returns the active PDF page number. Used by the bookmark button so the caller
         * doesn't have to ask the user.
         */
        getPdfPage: function () {
            return state.pdfCurrentPage || 1;
        },

        /**
         * Scroll a specific page into view. Triggers the lazy renderer too so the destination
         * page is ready by the time the scroll lands.
         */
        gotoPdfPage: function (pageNumber) {
            return scrollToPdfPage(pageNumber, true);
        },

        nextPdfPage: function () {
            return this.gotoPdfPage((state.pdfCurrentPage || 1) + 1);
        },

        prevPdfPage: function () {
            return this.gotoPdfPage((state.pdfCurrentPage || 1) - 1);
        },

        zoomIn: function () {
            var a = getActiveAdapter();
            if (a) a.zoomIn();
        },

        zoomOut: function () {
            var a = getActiveAdapter();
            if (a) a.zoomOut();
        },

        resetZoom: function () {
            var a = getActiveAdapter();
            if (a) a.resetZoom();
        },

        /**
         * @param {number} scale — PDF: user multiplier on fit-width (1 = default). EPUB: font scale (1 = 100%).
         */
        setScale: function (scale) {
            var a = getActiveAdapter();
            if (!a) return;
            var s = typeof scale === 'number' ? scale : parseFloat(scale);
            if (!isFinite(s) || s <= 0) return;
            a.setScale(s);
        },

        getDarkMode: function () {
            return readReaderDarkMode();
        },

        setDarkMode: function (on) {
            setReaderDarkMode(!!on);
        },

        /** Flip dark mode without a Blazor round-trip — the button's icon/style react via CSS off `.reader-dark`. */
        toggleDarkMode: function () {
            setReaderDarkMode(!readReaderDarkMode());
        },

        getReadingPrefs: function () {
            return readPrefs();
        },

        setReadingPrefs: function (partial) {
            setReadingPrefs(partial || {});
        },

        getToc: function () {
            return loadToc();
        },

        gotoEpubHref: function (href) {
            if (!href) return false;
            var sessionId = state.epubSessionId;
            chainEpubRendition(sessionId, 'gotoEpubHref failed', async function () {
                var r = state.rendition;
                if (!(await whenEpubManagerReady(r, sessionId))) return;
                var settled = waitForRelocated(r, 900);
                try { await Promise.resolve(r.display(href)); }
                catch (err) { console.warn('gotoEpubHref', err); }
                await settled;
            });
            return true;
        },

        getSpot: function () {
            return {
                cfi: state.currentCfi,
                page: state.pdfDoc ? (state.pdfCurrentPage || 1) : null,
                excerpt: visibleExcerpt(),
                chapter: state.currentChapter || null,
                bookmarkId: visibleBookmarkId(),
            };
        },

        setBookmarks: function (items) {
            state.bookmarkSpots = asList(items, arguments);
            notifyPlace(true);
        },

        setHighlights: function (items) {
            state.highlights = asList(items, arguments);
            paintEpubHighlights();
            paintPdfHighlights();
        },

        setLabels: function (labels) {
            state.labels = labels || {};
            refreshSelbarLabels();
        },

        copyText: async function (text) {
            if (!text) return;
            try {
                await navigator.clipboard.writeText(text);
                toast(readerLabel('copied', 'Copied'));
            } catch (e) { /* clipboard can be denied */ }
        },

        downloadText: function (filename, text) {
            var blob = new Blob([text || ''], { type: 'text/plain;charset=utf-8' });
            var link = document.createElement('a');
            link.href = URL.createObjectURL(blob);
            link.download = filename || 'export.txt';
            document.body.appendChild(link);
            link.click();
            link.remove();
            setTimeout(function () { URL.revokeObjectURL(link.href); }, 1000);
        },

        toast: function (message) {
            toast(message);
        },

        disposePdf: function () {
            if (pdfProgressTimer) { clearTimeout(pdfProgressTimer); pdfProgressTimer = null; }
            if (pdfScrollSyncTimer) {
                clearTimeout(pdfScrollSyncTimer);
                pdfScrollSyncTimer = null;
            }
            if (state.pdfContainer && state.pdfScrollListener) {
                state.pdfContainer.removeEventListener('scroll', state.pdfScrollListener);
            }
            if (state.pdfContainer && state.pdfMouseUp) {
                state.pdfContainer.removeEventListener('mouseup', state.pdfMouseUp);
            }
            state.pdfMouseUp = null;
            hideSelbar();
            state.pdfScrollListener = null;
            if (state.pdfPageObserver) {
                state.pdfPageObserver.disconnect();
                state.pdfPageObserver = null;
            }
            if (state.pdfDoc) {
                try { state.pdfDoc.destroy(); } catch (e) { }
                state.pdfDoc = null;
            }
            if (state.pdfContainer) {
                delete state.pdfContainer.dataset.swZoomGuard;
                state.pdfContainer.innerHTML = '';
            }
            state.pdfContainer = null;
            state.pdfContainerId = null;
            state.pdfPagesWrapper = null;
            state.pdfPageCount = 0;
            state.pdfCurrentPage = 1;
            state.pdfPageElements.clear();
            state.pdfRenderedPages.clear();
            state.pdfDotnetRef = null;
            state.pdfRenderQueue = Promise.resolve();
            state.pdfUserScale = 1;
            state.pendingPdfGoto = null;
            state.pdfSearchable = null;
            state.searchGen += 1;
            state.searchQuery = '';
        },

        /**
         * True when the open PDF has a text layer. Image-only scans return false.
         * EPUBs are always searchable; this is only consulted for PDFs.
         */
        pdfCanSearch: async function () {
            if (!state.pdfDoc) return true;
            if (state.pdfSearchable != null) return state.pdfSearchable;
            state.pdfSearchable = await probePdfText();
            return state.pdfSearchable;
        },

        clearSearch: function () {
            state.searchGen += 1;
            clearSearchPaint();
        },

        /**
         * Search the open book. Returns { searchable, cancelled, truncated, hits }.
         * A newer search cancels the one still walking the spine or the pages.
         */
        search: async function (query) {
            var q = String(query || '').replace(/\s+/g, ' ').trim();
            var gen = ++state.searchGen;
            if (!q) {
                clearSearchPaint();
                return { searchable: true, cancelled: false, truncated: false, hits: [] };
            }
            state.searchQuery = q;
            if (state.pdfDoc) {
                var can = await this.pdfCanSearch();
                if (gen !== state.searchGen) return { searchable: true, cancelled: true, truncated: false, hits: [] };
                if (!can) {
                    clearSearchPaint();
                    return { searchable: false, cancelled: false, truncated: false, hits: [] };
                }
                var pdf = await searchPdfBook(q, gen);
                if (pdf.cancelled || gen !== state.searchGen) {
                    return { searchable: true, cancelled: true, truncated: false, hits: [] };
                }
                paintPdfHighlights();
                return { searchable: true, cancelled: false, truncated: pdf.truncated, hits: pdf.hits };
            }
            if (!state.epub) {
                return { searchable: true, cancelled: false, truncated: false, hits: [] };
            }
            var epub = await searchEpubBook(q, gen);
            if (epub.cancelled || gen !== state.searchGen) {
                return { searchable: true, cancelled: true, truncated: false, hits: [] };
            }
            applyEpubReaderTheme();
            paintOpenEpubSearch();
            return { searchable: true, cancelled: false, truncated: epub.truncated, hits: epub.hits };
        },
    };

    installReaderKeyRouter();
})();
