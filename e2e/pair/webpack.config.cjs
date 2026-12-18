const { resolve } = require('node:path');
const client = require('../../core/ui/webpack.config.js');

// Isolate the test build. The release bundle must never load a Playwright
// callback. The app and its outbox observer still own the lifecycle.
module.exports = (env, argv) => {
    const config = client(env, argv);
    config.output.path = resolve(__dirname, '../../tmp/pair');
    config.resolve.alias['./revisions/resume$'] = resolve(__dirname, 'local-delivery.ts');
    return config;
};
