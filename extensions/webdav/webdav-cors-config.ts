const methods = 'GET, HEAD, PUT, MOVE, DELETE, OPTIONS';
const headers = 'Authorization, Cache-Control, Content-Type, Destination, Overwrite, If, If-Match, If-None-Match';
const exposed = 'ETag, Last-Modified';

export function webDavAppOrigin(): string | undefined {
    if (location.protocol !== 'https:' && location.protocol !== 'http:') return;
    return window.origin === location.origin ? location.origin : undefined;
}

export function apacheCorsConfig(origin: string, path: '/dav/' | '/remote.php/dav/', browserSession = false): string {
    const pattern = path === '/dav/' ? 'dav/' : 'remote[.]php/dav/';
    return [
        'RewriteEngine On',
        'RewriteCond %{REQUEST_METHOD} =OPTIONS',
        'RewriteRule ^/?' + pattern + ' - [R=204,L]',
        '',
        '<Location "' + path + '">',
        '    Header onsuccess unset Access-Control-Allow-Origin',
        '    Header always set Access-Control-Allow-Origin "' + origin + '"',
        ...(browserSession ? [
            '    Header onsuccess unset Access-Control-Allow-Credentials',
            '    Header always set Access-Control-Allow-Credentials "true"'
        ] : []),
        '    Header always set Access-Control-Allow-Methods "' + methods + '"',
        '    Header always set Access-Control-Allow-Headers "' + headers + '"',
        '    Header always set Access-Control-Expose-Headers "' + exposed + '"',
        '</Location>'
    ].join('\n');
}

export function nginxCorsConfig(origin: string, browserSession = false): string {
    return [
        'add_header Access-Control-Allow-Origin "' + origin + '" always;',
        ...(browserSession ? ['add_header Access-Control-Allow-Credentials "true" always;'] : []),
        'add_header Access-Control-Allow-Methods "' + methods + '" always;',
        'add_header Access-Control-Allow-Headers "' + headers + '" always;',
        'add_header Access-Control-Expose-Headers "' + exposed + '" always;',
        '',
        'if ($request_method = OPTIONS) {',
        '    return 204;',
        '}'
    ].join('\n');
}
