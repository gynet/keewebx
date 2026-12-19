// Optional deployment injection point, loaded before the bundle and by the
// service worker. Deployments overwrite this file at startup; the no-op
// default is kept so that dev servers never 404 on it and to document the
// expected shape: { origins: ['https://a', ...] } ('*' allowed).
// Note: keep a real statement here, Terser strips comment-only files.
globalThis.__KEEWEBX_APP_UPDATE_RUNTIME__ = globalThis.__KEEWEBX_APP_UPDATE_RUNTIME__ || {};
