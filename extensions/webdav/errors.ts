export const webDavWriteNeedsEtag = 'WebDAV needs a strong ETag for safe writes';
export const webDavWriteUnverified = 'WebDAV returned a different file after writing';
export const webDavMoveRejected = 'WebDAV rejected a conditional move for an unchanged vault';

export class WebDavTransportError extends Error {
    constructor(message: string, readonly possibleCors = false) {
        super(message);
    }
}
