import { accessSync, constants, lstatSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
import { invitationTerminal } from '@keewebx/p2p/qr';

const chooseFile = 'Choose a new writable path for invitationFile.';
const needTerminal = 'Use a wide interactive terminal or set invitationFile in the configuration.';

export class PairTerminalError extends Error {
    constructor(readonly hint: typeof chooseFile | typeof needTerminal) { super(hint); }
}

// Read just the first complete answer. A pipe can split a line across writes,
// or close with an incomplete answer. Neither case implies approval.
function answer(signal: AbortSignal): Promise<boolean> {
    const input = process.stdin;
    if (signal.aborted || input.readableEnded || input.destroyed) return Promise.resolve(false);
    return new Promise(resolve => {
        let prefix = '';
        function finish(accepted: boolean) {
            signal.removeEventListener('abort', cancel);
            input.off('end', cancel).off('close', cancel).off('error', cancel).off('data', read);
            input.pause();
            resolve(accepted);
        }
        function cancel() { finish(false); }
        function read(chunk: Buffer | string) {
            // A complete answer is at most five bytes, including CRLF.
            prefix += chunk.slice(0, 5).toString();
            const end = prefix.indexOf('\n');
            if (end >= 0) finish(/^yes\r?$/.test(prefix.slice(0, end)));
            else if (prefix.length >= 5) cancel();
        }
        signal.addEventListener('abort', cancel, { once: true });
        input.once('end', cancel).once('close', cancel).once('error', cancel).on('data', read);
        input.resume();
    });
}

export function pairTerminal(outputFile?: string) {
    const output = process.stdout;
    if (!output.isTTY && outputFile === undefined) throw new PairTerminalError(needTerminal);
    if (outputFile !== undefined) {
        let exists;
        try {
            accessSync(dirname(outputFile), constants.W_OK);
            exists = lstatSync(outputFile, { throwIfNoEntry: false });
        } catch { throw new PairTerminalError(chooseFile); }
        if (!outputFile || exists) throw new PairTerminalError(chooseFile);
    }

    return {
        invite(text: string) {
            const qr = output.isTTY ? invitationTerminal(text) : '';
            const fits = qr && stripVTControlCharacters(qr.split('\n', 1)[0]).length <= output.columns;
            if (outputFile !== undefined) {
                // Exclusive creation still applies if someone created the file
                // after the initial check but before the invitation was ready.
                try { writeFileSync(outputFile, text, { flag: 'wx', mode: 0o600 }); }
                catch { throw new PairTerminalError(chooseFile); }
                output.write('Invitation saved. Open it on the other device.\n');
            }
            if (fits) output.write(`Scan this code on the other device.\n${qr}\n`);
            else if (outputFile === undefined) throw new PairTerminalError(needTerminal);
        },
        async confirm(code: string, signal: AbortSignal) {
            if (signal.aborted || !/^[A-Za-z0-9]{10}$/.test(code)) return false;
            output.write(`Compare code: ${code.slice(0, 5)} ${code.slice(5)}\n`);
            output.write('Type yes to confirm a match, or press Enter to cancel.\n');
            return answer(signal);
        }
    };
}
