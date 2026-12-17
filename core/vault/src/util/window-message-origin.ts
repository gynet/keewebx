/** Use only with messages sent to and checked against the current window. */
export function windowMessageTargetOrigin(): string {
    const { protocol, origin } = location;
    // WebKit reports "file://" through location.origin for opaque file documents.
    return protocol === 'file:' || origin === 'null' ? '*' : origin;
}
