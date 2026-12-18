// Preload in the browser-copies child. Its first stdin read happens only
// after opening SQLite. Signal the parent, then wait for the actual input.
import { spyOn } from 'bun:test';

const read = Bun.stdin.text.bind(Bun.stdin);
spyOn(Bun.stdin, 'text').mockImplementation(() => {
    process.stdout.write('R');
    return read();
});
