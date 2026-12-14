import { defineConfig, devices } from '@playwright/test';
import core from './core-ci.playwright.config';

// Let the temporary Firefox profile use the local STUN fixture with mDNS enabled.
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
                    'media.peerconnection.ice.loopback': true
                }
            }
        }
    }]
});
