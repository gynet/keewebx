import { defineConfig } from '@playwright/test';
import core from './core-ci.playwright.config';

// Reuse the normal initial-sync journey, including encrypted saves in both
// directions. Never persist traces or screenshots of the temporary inputs.
export default defineConfig({
    ...core,
    reporter: 'line',
    outputDir: './test-results-sync-turn',
    use: { ...core.use, trace: 'off', video: 'off', screenshot: 'off' },
    projects: core.projects!.flatMap(project => ['udp', 'tcp'].map(transport => ({
        ...project,
        name: project.name + '-turn-' + transport,
        testMatch: '**/next-device-sync.spec.ts',
        grep: /@first-sync/,
        metadata: { turnTransport: transport },
        use: {
            ...project.use,
            launchOptions: project.name === 'new-firefox' ?
                { firefoxUserPrefs: { 'media.peerconnection.ice.loopback': true } } : {}
        }
    })))
});
