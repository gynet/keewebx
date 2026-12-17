import { useEffect, useState } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import { t } from 'app/i18n';

declare function require(module: '@keewebx/p2p/browser'): typeof import('@keewebx/p2p/browser');

export function useConnectionStatus() {
    const { rtcDiagnostics } = require('@keewebx/p2p/browser');
    const [status, setStatus] = useState(rtcDiagnostics.snapshot);
    useEffect(() => {
        const refresh = () => setStatus(rtcDiagnostics.snapshot());
        const stop = rtcDiagnostics.subscribe(refresh);
        refresh();
        return stop;
    }, [rtcDiagnostics]);

    const path = {
        idle: t('No active connection'), direct: t('Connected directly'), unknown: t('Checking the connection path. Transfer paused.'),
        mixed: t('Direct and TURN connections'),
        relay: status.relayAllowed ? t('Using TURN') : t('Relay blocked')
    };
    const label = path[status.route];
    // A verified relay can stay active while a second peer is still negotiating.
    return { status, path: status.hasUnverifiedPath && status.route !== 'unknown'
        ? t('{} · Transfers on unverified paths are paused.', label) : label };
}

function ConnectionDetails({ turnAllowed }: { turnAllowed: boolean }) {
    const { status, path } = useConnectionStatus();
    const discovery = {
        idle: t('Idle'), connecting: t('Connecting…'), online: t('Connected'), offline: t('Unreachable')
    };
    const failures = {
        discovery: t('Discovery failed. Check the relay addresses on both devices.'),
        ice: turnAllowed ? t('No connection found. Check STUN and the TURN settings on both devices.') :
            t('No direct path found. Check STUN or try the same Wi-Fi network.'),
        relay: turnAllowed ? t('Vault transfer stopped because the selected relay was not authorized.') :
            t('A relay was selected. Vault transfer stopped because only direct connections are allowed.'),
        unverified: t('Vault transfer paused because the browser could not verify the connection path.'),
        interrupted: t('The peer disconnected. Keep both pages visible to reconnect.')
    };
    return <>
        <dl class="device-sync__diagnostics">
            <dt>WebRTC</dt><dd>{status.webrtc ? t('Available') : t('Unavailable')}</dd>
            <dt>{t('Device discovery')}</dt><dd>{discovery[status.discovery]}</dd>
            <dt>{t('Connection path')}</dt><dd>{path}</dd>
            {status.route !== 'idle' && <>
                <dt>{t('Local ICE candidate')}</dt><dd>{status.local === 'unknown' ? t('Unknown') : status.local}</dd>
                <dt>{t('Remote ICE candidate')}</dt><dd>{status.remote === 'unknown' ? t('Unknown') : status.remote}</dd>
            </>}
        </dl>
        {status.failure && <small role="status">{failures[status.failure]}</small>}
    </>;
}

export function NetworkDiagnostics({ turnAllowed }: { turnAllowed: boolean }) {
    const [open, setOpen] = useState(false);
    return <details class="device-sync__network-report" onToggle={e => setOpen(e.currentTarget.open)}>
        <summary>{t('Network diagnostics')}<Icon name="chevron" /></summary>
        {open && <ConnectionDetails turnAllowed={turnAllowed} />}
    </details>;
}
