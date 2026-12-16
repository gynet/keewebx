import { useEffect, useState } from 'preact/hooks';
import { Icon } from 'ui-kit/mark';
import { t } from '../../../i18n';

declare function require(module: '@keewebx/p2p/browser'): typeof import('@keewebx/p2p/browser');

function ConnectionDetails() {
    const { rtcDiagnostics } = require('@keewebx/p2p/browser');
    const [status, setStatus] = useState(rtcDiagnostics.snapshot);
    useEffect(() => {
        const refresh = () => setStatus(rtcDiagnostics.snapshot());
        const stop = rtcDiagnostics.subscribe(refresh);
        refresh();
        return stop;
    }, [rtcDiagnostics]);

    const discovery = {
        idle: t('Idle'), connecting: t('Connecting…'), online: t('Connected'), offline: t('Unreachable')
    };
    const path = {
        idle: t('No active connection'), direct: t('Direct'), relay: t('Relay blocked'), unknown: t('Unverified')
    };
    const failures = {
        discovery: t('Discovery failed. Check the relay addresses on both devices.'),
        ice: t('No direct path found. Check STUN or try the same Wi-Fi network.'),
        relay: t('A relay was selected. Vault transfer stopped because only direct connections are allowed.'),
        unverified: t('Vault transfer paused because the browser could not verify a direct connection.'),
        interrupted: t('The peer disconnected. Keep both pages visible to reconnect.')
    };
    return <>
        <dl class="device-sync__diagnostics">
            <dt>WebRTC</dt><dd>{status.webrtc ? t('Available') : t('Unavailable')}</dd>
            <dt>{t('Device discovery')}</dt><dd>{discovery[status.discovery]}</dd>
            <dt>{t('Connection path')}</dt><dd>{path[status.route]}</dd>
            {status.route !== 'idle' && <>
                <dt>{t('Local ICE candidate')}</dt><dd>{status.local === 'unknown' ? t('Unknown') : status.local}</dd>
                <dt>{t('Remote ICE candidate')}</dt><dd>{status.remote === 'unknown' ? t('Unknown') : status.remote}</dd>
            </>}
        </dl>
        {status.failure && <small role="status">{failures[status.failure]}</small>}
    </>;
}

export function NetworkDiagnostics() {
    const [open, setOpen] = useState(false);
    return <details class="device-sync__network" onToggle={e => setOpen(e.currentTarget.open)}>
        <summary>{t('Network diagnostics')}<Icon name="chevron" /></summary>
        {open && <ConnectionDetails />}
    </details>;
}
