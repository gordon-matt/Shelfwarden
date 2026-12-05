/**
 * Runs in <head> before paint so the ebook reader opens in the saved page colour
 * with no light-then-dark flash. Kept in sync by reader.js (shelfwarden.reader.prefs).
 */
(function () {
    var PREFS_KEY = 'shelfwarden.reader.prefs';
    var DARK_KEY = 'shelfwarden.reader.darkMode';

    try {
        var theme = 'light';
        var raw = localStorage.getItem(PREFS_KEY);
        if (raw) {
            var prefs = JSON.parse(raw);
            if (prefs && (prefs.theme === 'sepia' || prefs.theme === 'dark' || prefs.theme === 'light')) {
                theme = prefs.theme;
            }
        } else if (localStorage.getItem(DARK_KEY) === '1') {
            theme = 'dark';
        }

        var root = document.documentElement;
        root.classList.toggle('reader-dark', theme === 'dark');
        root.classList.toggle('reader-theme-dark', theme === 'dark');
        root.classList.toggle('reader-theme-sepia', theme === 'sepia');
        root.setAttribute('data-reader-theme', theme);
    } catch (e) {
        /* private mode / blocked storage */
    }
})();
