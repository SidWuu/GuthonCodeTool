(function initializeUiPreferences(root) {
  const UI_PREFS_STORAGE_KEY = 'guthonBridgeUiPrefs';
  const DEFAULT_UI_PREFS = Object.freeze({
    enableLayout: true,
    enableTabSorter: true,
    toolbarHidden: false,
  });

  function normalizeUiPrefs(raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    return {
      enableLayout: typeof src.enableLayout === 'boolean' ? src.enableLayout : DEFAULT_UI_PREFS.enableLayout,
      enableTabSorter: typeof src.enableTabSorter === 'boolean' ? src.enableTabSorter : DEFAULT_UI_PREFS.enableTabSorter,
      toolbarHidden: typeof src.toolbarHidden === 'boolean' ? src.toolbarHidden : DEFAULT_UI_PREFS.toolbarHidden,
    };
  }

  function readUiPrefs(storageLocal) {
    if (!storageLocal?.get) return Promise.resolve(normalizeUiPrefs(null));
    return new Promise((resolve) => {
      try {
        storageLocal.get([UI_PREFS_STORAGE_KEY], (items) => {
          resolve(normalizeUiPrefs(items?.[UI_PREFS_STORAGE_KEY]));
        });
      } catch {
        resolve(normalizeUiPrefs(null));
      }
    });
  }

  function saveUiPrefs(storageLocal, patch) {
    const next = normalizeUiPrefs(patch);
    if (!storageLocal?.set) return Promise.resolve(next);
    return new Promise((resolve) => {
      try {
        storageLocal.set({ [UI_PREFS_STORAGE_KEY]: next }, () => resolve(next));
      } catch {
        resolve(next);
      }
    });
  }

  const api = {
    UI_PREFS_STORAGE_KEY,
    DEFAULT_UI_PREFS,
    normalizeUiPrefs,
    readUiPrefs,
    saveUiPrefs,
  };
  root.GuthonBridgeUiPrefs = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(typeof globalThis !== 'undefined' ? globalThis : self);
