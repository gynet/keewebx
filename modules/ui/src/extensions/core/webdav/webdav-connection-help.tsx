import { useEffect, useId, useRef, useState } from 'preact/hooks';
import { PromptDialog } from '../../../prompt-dialog';
import { t } from '../../../i18n';
import { apacheCorsConfig, nginxCorsConfig, webDavAppOrigin } from './webdav-cors-config';
import { webDavError } from './webdav-error';
import './webdav-connection-help.css';

function serverGuides(origin: string, browserSession: boolean) {
    return [
        { name: 'Nextcloud', config: apacheCorsConfig(origin, '/remote.php/dav/', browserSession),
            guide: t('Use the full DAV file URL and a Nextcloud app password. Add this to the Apache virtual host serving Nextcloud. For an Nginx reverse proxy, use the Nginx rules in its existing DAV location.'),
            docs: 'https://docs.nextcloud.com/server/latest/user_manual/en/files/access_webdav.html' },
        { name: 'Apache', config: apacheCorsConfig(origin, '/dav/', browserSession),
            guide: t('Enable mod_headers and mod_rewrite. Add this to the WebDAV virtual host and replace the DAV path in both rules with your own.'),
            docs: 'https://httpd.apache.org/docs/2.4/mod/mod_headers.html' },
        { name: 'Nginx', config: nginxCorsConfig(origin, browserSession),
            guide: t('Add this inside the existing WebDAV location. If you proxy WebDAV, send each CORS header from a single layer.'),
            docs: 'https://nginx.org/en/docs/http/ngx_http_headers_module.html' },
        { name: 'Synology DSM', config: nginxCorsConfig(origin, browserSession),
            guide: t('Enable HTTPS in WebDAV Server. The default HTTPS port is 5006. Add these rules to the DAV location of the Nginx reverse proxy that serves it.'),
            docs: 'https://kb.synology.com/en-us/DSM/help/WebDAVServer/webdav_server?version=7' }
    ];
}

export function WebDavConnectionHelp({ close, test, focus, browserSession = false }: {
    browserSession?: boolean;
    close(): void; test?(signal: AbortSignal): Promise<void>; focus?(): HTMLElement | null;
}) {
    const id = useId();
    const origin = webDavAppOrigin();
    const guides = origin ? serverGuides(origin, browserSession) : [];
    const [selected, setSelected] = useState(0);
    const [copyStatus, setCopyStatus] = useState<{ index: number; message: string }>();
    const [testing, setTesting] = useState(false);
    const [result, setResult] = useState('');
    const tablist = useRef<HTMLDivElement>(null);
    const code = useRef<HTMLPreElement>(null);
    const pending = useRef<AbortController>(undefined);
    useEffect(() => () => pending.current?.abort(), []);
    const guide = guides[selected];
    const copy = async () => {
        if (!guide) return;
        let message: string;
        try {
            await navigator.clipboard.writeText(guide.config);
            message = t('Configuration copied.');
        } catch {
            if (code.current) {
                const range = document.createRange();
                range.selectNodeContents(code.current);
                const selection = window.getSelection();
                selection?.removeAllRanges();
                selection?.addRange(range);
            }
            message = t('Copy is unavailable. Copy the configuration manually.');
        }
        setCopyStatus({ index: selected, message });
    };
    const retry = async () => {
        if (!test || pending.current) return;
        const controller = new AbortController();
        pending.current = controller;
        setTesting(true);
        setResult('');
        try {
            await test(controller.signal);
            if (!controller.signal.aborted) setResult(browserSession
                ? t('Sign-in verified. Close this dialog and continue.')
                : t('The WebDAV file is reachable. Close this dialog and try unlocking again.'));
        } catch (error) {
            if (!controller.signal.aborted) setResult(webDavError(String(error), browserSession));
        } finally {
            pending.current = undefined;
            if (!controller.signal.aborted) setTesting(false);
        }
    };
    return <PromptDialog title={t('WebDAV connection help')} icon="cloud" cancel={close}
        closeLabel={t('Close connection help')} focusHeading getReturnFocus={focus}>
        <div class="webdav-connection-help">
            <p>{t('The browser could not read the server response. Check the file address, HTTPS certificate, and cross-origin access (CORS).')}</p>
            {test && <div class="webdav-connection-help__retry">
                <button class="pill pill--primary" type="button" disabled={testing} onClick={() => void retry()}>
                    {testing ? t('Testing connection…') : t('Test again')}
                </button>
                {result && <p role="status">{result}</p>}
            </div>}
            {guide && origin ? <>
                <p>{t('Allow requests from this app origin on the WebDAV server.')}</p>
                {browserSession && <p>{t('Allow OPTIONS without sign-in. Keep file requests protected. Return Access-Control-Allow-Credentials: true on both the preflight and the file response.')}</p>}
                <p class="webdav-connection-help__origin"><code>{origin}</code></p>
                <div class="webdav-connection-help__tabs" ref={tablist} role="tablist" aria-label={t('WebDAV server')}>
                    {guides.map(({ name }, index) => <button class="pill" key={name} type="button" role="tab"
                        id={id + '-tab-' + index} aria-controls={id + '-panel'} aria-selected={index === selected}
                        tabIndex={index === selected ? 0 : -1} onClick={() => setSelected(index)} onKeyDown={event => {
                            const next = event.key === 'ArrowRight' ? (index + 1) % guides.length
                                : event.key === 'ArrowLeft' ? (index + guides.length - 1) % guides.length
                                : event.key === 'Home' ? 0 : event.key === 'End' ? guides.length - 1 : -1;
                            if (next < 0) return;
                            event.preventDefault();
                            setSelected(next);
                            tablist.current?.querySelectorAll<HTMLButtonElement>('[role=tab]')[next]?.focus();
                        }}>{name}</button>)}
                </div>
                <section role="tabpanel" id={id + '-panel'} aria-labelledby={id + '-tab-' + selected}>
                    <p>{guide.guide}</p>
                    <pre ref={code} tabIndex={0} aria-label={t('CORS configuration')}><code>{guide.config}</code></pre>
                    <div class="webdav-connection-help__actions">
                        <button class="pill" type="button" onClick={() => void copy()}>{t('Copy configuration')}</button>
                        <a href={guide.docs} target="_blank" rel="noopener noreferrer">{t('Server documentation')}</a>
                    </div>
                    {copyStatus?.index === selected && <p role="status">{copyStatus.message}</p>}
                </section>
            </> : <p>{t('Serve KeeWebX over HTTPS or localhost to get a configuration for its app origin. Local files do not have a unique web origin.')}</p>}
        </div>
    </PromptDialog>;
}
