import { defineConfig } from '@playwright/test';
import core from './core-ci.playwright.config';

// Reuse the normal initial-sync journey, including encrypted saves in both
// directions. Never persist traces or screenshots of the temporary inputs.
const modes = [
    { name: 'direct-with-permission', metadata: { turnTransport: 'udp', expectDirect: true } },
    { name: 'turn-udp', metadata: { turnTransport: 'udp' } },
    { name: 'turn-tcp', metadata: { turnTransport: 'tcp' } },
    { name: 'file-direct', metadata: { localHtml: true } },
    { name: 'file-turn', metadata: { localHtml: true, turnTransport: 'udp' } }
];

export default defineConfig({
    ...core,
    reporter: 'line',
    outputDir: './test-results-sync-turn',
    use: { ...core.use, trace: 'off', video: 'off', screenshot: 'off' },
    projects: core.projects!.flatMap(project => modes.map(mode => ({
        ...project,
        name: project.name + '-' + mode.name,
        testMatch: '**/next-keewebx-mesh.spec.ts',
        grep: mode.name === 'file-direct' ? /@first-sync|TURN needs explicit consent|locking a vault revokes/ : /@first-sync/,
        metadata: { ...mode.metadata, staticBuild: true },
        use: {
            ...project.use,
            launchOptions: project.name === 'new-firefox' ?
                { firefoxUserPrefs: { 'media.peerconnection.ice.loopback': true } } : {}
        }
    })))
});
