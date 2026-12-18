// Optional deployment injection point, loaded before the bundle and by the service worker.
// the empty default is kept to prevent 404 errors
// (webpack Terser would remove empty files or files with comments only )
globalThis.__KEEWEBX_APP_UPDATE_RUNTIME__ = globalThis.__KEEWEBX_APP_UPDATE_RUNTIME__ || {};
