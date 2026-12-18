// @ts-check
// Every app entry loads the same bundle. The old URLs also serve installed apps
// and extensions with an explicitly configured app document.
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');
const webpack = require('webpack');
const MiniCssExtractPlugin = require('mini-css-extract-plugin');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const CopyWebpackPlugin = require('copy-webpack-plugin');

const rootDir = __dirname;
const historyPreview = process.env.KEEWEBX_BACKUP_HISTORY_PREVIEW_UNTIL;
const historyPreviewUntil = historyPreview ? Date.parse(historyPreview) : null;
if (historyPreview && !Number.isFinite(historyPreviewUntil)) {
    throw new Error('KEEWEBX_BACKUP_HISTORY_PREVIEW_UNTIL must be a timestamp with a timezone');
}
const themeDirectoryKeys = JSON.parse(process.env.KEEWEBX_THEME_DIRECTORY_KEYS || '{}');
if (!themeDirectoryKeys || Array.isArray(themeDirectoryKeys) || typeof themeDirectoryKeys !== 'object' ||
    Object.entries(themeDirectoryKeys).some(([id, key]) => !/^[a-zA-Z0-9_-]{1,80}$/.test(id) ||
        typeof key !== 'string' || key.length > 250 || !/^[a-zA-Z0-9_-]+$/.test(key))) {
    throw new Error('KEEWEBX_THEME_DIRECTORY_KEYS must contain public P-256 keys in base64url SPKI form');
}
const browserConnections = process.env.KEEWEBX_NEW_EXTENSION !== '0';
const offlineEnabled = !process.env.KEEWEBX_STORAGE_NAMESPACE;
const bridgeDir = path.resolve(rootDir, '../../extensions/connect/bridge');
const vaultDir = path.join(rootDir, '../vault');
const pkg = require('./package.json');
const extraSource = process.env.KEEWEBX_EXTRA_SOURCE_DIR;
const connectInstaller = fs.readFileSync(path.join(rootDir, '../../extensions/connect/client/userscript/keewebx-connect.user.js'), 'utf8');
const connectInstallerVersion = /^\/\/ @version\s+(\d+\.\d+\.\d+)$/m.exec(connectInstaller)?.[1];
if (!connectInstallerVersion) throw new Error('The Connect userscript is missing its version');
const gitSha = process.env.GITHUB_SHA || process.env.GIT_SHA || (() => {
    try { return execSync('git rev-parse HEAD', { cwd: rootDir }).toString().trim(); }
    catch { return 'unknown'; }
})();
const buildTime = new Date().toISOString();

/**
 * @param {unknown} env
 * @param {{ mode?: import("webpack").Configuration["mode"] }} argv
 * @returns {import("webpack").Configuration}
 */
module.exports = (env, argv) => {
    const mode = argv.mode || 'development';
    const devMode = mode === 'development';
    return {
        mode,
        entry: { next: path.join(rootDir, 'src/index.tsx'),
            ...(offlineEnabled ? { 'service-worker': path.join(rootDir, 'sw/service-worker.ts') } : {}),
            'connect-port/relay': path.join(bridgeDir, 'relay.js'),
            'connect-port/worker': path.join(bridgeDir, 'worker.js') },
        output: {
            path: path.resolve(rootDir, '../../dist'),
            filename: ({ chunk }) => chunk?.name === 'service-worker' || chunk?.name?.startsWith('connect-port/') ? '[name].js' : 'js/[name].js',
            clean: true
        },
        target: 'web',
        devServer: {
            host: '127.0.0.1',
            port: Number(process.env.PORT || 8085),
            static: { directory: path.resolve(rootDir, '../../dist') },
            open: false,
            historyApiFallback: false
        },
        performance: { hints: false },
        resolve: {
            extensions: ['.tsx', '.ts', '.js', '.json'],
            extensionAlias: { '.js': ['.js', '.ts'] },
            // This package's own folders first, then the vault package.
            modules: [
                ...(extraSource ? [path.resolve(extraSource)] : []),
                path.join(rootDir, 'src'),
                path.join(rootDir, '../vault/src'),
                path.join(rootDir, 'node_modules'),
                path.join(rootDir, '../../node_modules'),
                'node_modules'
            ],
            alias: {
                app: path.join(rootDir, 'src'),
                'vault/extension-host': path.join(vaultDir, 'src/extension-host'),
                'ui-kit': path.join(rootDir, '../ui-kit/src'),
                'extension-contract': path.join(rootDir, '../extension-contract/src'),
                boot: path.join(rootDir, '../vault/src/boot.ts'),
                'demo.kdbx': path.join(vaultDir, 'resources/Demo.kdbx'),
                'public-key.pem': path.join(vaultDir, 'resources/public-key.pem'),
                'public-key-new.pem': path.join(vaultDir, 'resources/public-key-new.pem'),
                argon2: 'hash-wasm/dist/argon2.umd.min.js'
            },
            fallback: { crypto: false, fs: false, path: false, process: false, Buffer: false }
        },
        module: {
            rules: [
                {
                    test: /\.tsx?$/,
                    exclude: /node_modules/,
                    use: {
                        loader: 'ts-loader',
                        options: {
                            transpileOnly: true,
                            configFile: path.join(rootDir, 'tsconfig.json'),
                            compilerOptions: { noEmit: false }
                        }
                    }
                },
                {
                    test: /runtime-info\.[jt]s$/,
                    loader: 'string-replace-loader',
                    options: {
                        multiple: [
                            { search: /@@VERSION/g, replace: pkg.version },
                            { search: /@@BETA/g, replace: '' },
                            { search: /@@DATE/g, replace: new Date().toISOString().replace(/T.*/, '') },
                            { search: /@@COMMIT/g, replace: gitSha.slice(0, 7) },
                            { search: /@@DEVMODE/g, replace: devMode ? '1' : '' },
                            { search: /@@APPLE_TEAM_ID/g, replace: '' }
                        ]
                    }
                },
                { test: /\.css$/, use: [MiniCssExtractPlugin.loader, 'css-loader'] },
                {
                    test: /\.svg$/,
                    include: /[\\/]@phosphor-icons[\\/]core[\\/]assets[\\/]/,
                    type: 'asset/source'
                },
                { test: /argon2\.umd\.min\.js$/, loader: 'raw-loader' },
                { test: /\.pem$/, loader: 'raw-loader' },
                { test: /\.kdbx$/, loader: 'base64-loader' }
            ]
        },
        plugins: [
            new webpack.DefinePlugin({
                __KW_STORAGE_NAMESPACE__: JSON.stringify(process.env.KEEWEBX_STORAGE_NAMESPACE || ''),
                __KW_NEW_EXTENSION__: browserConnections,
                __KW_DEVICE_SYNC__: process.env.KEEWEBX_DEVICE_SYNC !== '0',
                __KW_BACKUP_HISTORY_PREVIEW__: process.env.KEEWEBX_BACKUP_HISTORY_PREVIEW === '1' || !!historyPreview,
                __KW_BACKUP_HISTORY_PREVIEW_UNTIL__: JSON.stringify(historyPreviewUntil),
                __KW_THEME_PACK_IMPORT__: process.env.KEEWEBX_THEME_PACK_IMPORT === '1',
                __KW_THEME_DIRECTORY_KEYS__: JSON.stringify(themeDirectoryKeys),
                __KEEWEBX_CONNECT_INSTALLER_VERSION__: JSON.stringify(connectInstallerVersion),
				/* by default, hosted app have app update activated (or else cache won't work)*/
                __KEEWEBX_HOSTED_APP_UPDATES__: process.env.KEEWEBX_HOSTED_APP_UPDATES === undefined || process.env.KEEWEBX_HOSTED_APP_UPDATES === '1',
                __KEEWEBX_TEST_APP_UPDATES__: process.env.KEEWEBX_TEST_APP_UPDATES === '1',
                __KEEWEBX_APP_UPDATE_ORIGINS__: JSON.stringify(process.env.KEEWEBX_APP_UPDATE_ORIGINS || ''),
                __KEEWEBX_BUILD_SHA__: JSON.stringify(gitSha),
                __KEEWEBX_BUILD_SHA_SHORT__: JSON.stringify(gitSha.slice(0, 7)),
                __KEEWEBX_BUILD_TIME__: JSON.stringify(buildTime)
            }),
            new MiniCssExtractPlugin({ filename: 'css/[name].css' }),
            ...['index.html', 'next.html', 'classic.html', 'classic/index.html'].map(filename => new HtmlWebpackPlugin({
                template: path.join(rootDir, 'src/next.html'),
                templateParameters: {
                    offlineEnabled, browserConnections,
                    localHtmlPolicy: fs.readFileSync(path.join(vaultDir, 'resources/local-html-policy.js'), 'utf8'),
                    manifest: filename === 'next.html' ? 'manifest-new.json' : 'manifest.json',
                    nested: filename === 'classic/index.html'
                },
                filename,
                chunks: ['next'],
                inject: 'body',
                publicPath: ''
            })),
            new CopyWebpackPlugin({ patterns: [
                // Default runtime self-update config; the container entrypoint
                // overwrites it, an empty file avoids 404s in dev servers.
                { from: path.join(rootDir, 'src/runtime-config.js'), to: 'runtime-config.js', toType: 'file' },
                { from: path.join(rootDir, 'assets/icons'), to: 'icons' },
                { from: path.join(rootDir, 'assets/manifest/browserconfig.xml'), to: 'browserconfig.xml' },
                ...(offlineEnabled ? [
                    { from: path.join(rootDir, 'assets/manifest/manifest.json'), to: 'manifest.json' },
                    { from: path.join(rootDir, 'assets/manifest/manifest.json'), to: 'manifest-new.json',
                        transform: (/** @type {Buffer} */ content) => JSON.stringify({ ...JSON.parse(content.toString()), id: './next.html', start_url: './next.html' }) }
                ] : []),
                { from: path.join(rootDir, '../../LICENSE'), to: 'LICENSE', toType: 'file' },
                { from: path.join(rootDir, '../../THIRD-PARTY-LICENSES.md'), to: 'THIRD-PARTY-LICENSES.md' }
            ] }),
            new HtmlWebpackPlugin({
                template: path.join(bridgeDir, 'connect.html'),
                filename: 'connect.html',
                inject: false,
                chunks: []
            }),
            new HtmlWebpackPlugin({ template: path.join(bridgeDir, 'relay.html'), filename: 'connect-port/relay.html', inject: false, chunks: [] }),
            { apply(compiler) {
                compiler.hooks.thisCompilation.tap('ConnectInstaller', compilation => {
                    compilation.hooks.processAssets.tap({ name: 'ConnectInstaller', stage: webpack.Compilation.PROCESS_ASSETS_STAGE_ADDITIONAL }, () => {
                        compilation.emitAsset('connect-port/keewebx-connect.user.js', new webpack.sources.RawSource(connectInstaller), { minimized: true });
                    });
                });
            } },
        ],
        externals: { xmldom: 'null', '@xmldom/xmldom': 'null', crypto: 'null', fs: 'null', path: 'null' },
        devtool: devMode ? 'source-map' : undefined
    };
};
