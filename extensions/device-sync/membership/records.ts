import { fileRecords } from 'storage/file-records';

export function membershipRecords(fileId: string) {
    const membership = fileRecords(fileId, 'membership');
    return {
        head: membership.key('head'),
        withdrawn: membership.key('withdrawn'),
        pending: (peer: string) => membership.key('outbound', peer),
        introductions: fileRecords(fileId, 'membership', 'introduction')
    };
}
