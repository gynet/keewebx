import { defineConfig, devices } from '@playwright/test';
import core from './core-ci.playwright.config';

// The peers share one runner with an in-memory relay and no external STUN.
// Its isolated WebKit and Firefox processes cannot resolve each other's mDNS names.
export default defineConfig({
    ...core,
    projects: [{
        name: 'firefox-to-mobile-webkit',
        testMatch: '**/next-device-sync.spec.ts',
        grep: /@first-sync/,
        metadata: { webkitReceiver: true },
        use: {
            ...devices['Desktop Firefox'],
            launchOptions: {
                firefoxUserPrefs: {
                    'media.peerconnection.ice.loopback': true,
                    'media.peerconnection.ice.obfuscate_host_addresses': false
                }
            }
        }
    }]
});
