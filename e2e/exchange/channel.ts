import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

type Side = 'host' | 'runner';

export const headlessBrowsers = ['chromium', 'firefox'] as const;

export function headlessBrowser(pair: string) {
    return headlessBrowsers.find(engine => pair === 'headless-' + engine);
}

interface Transport {
    send(name: string, body: string): Promise<void>;
    read(name: string): string | undefined;
}

function disk(directory: string): Transport {
    return {
        async send(name, body) {
            const path = join(directory, name);
            writeFileSync(path + '.pending', body, { flag: 'wx' });
            renameSync(path + '.pending', path);
        },
        read(name) {
            const path = join(directory, name);
            if (existsSync(path)) return readFileSync(path, 'utf8');
        }
    };
}

const command = { encoding: 'utf8', timeout: 30_000, maxBuffer: 1024 * 1024 } as const;

export function sourceCommit() {
    // The CI source archive has already been matched to the event commit.
    const commit = process.env.GITHUB_ACTIONS === 'true'
        ? process.env.GITHUB_SHA
        : execFileSync('git', ['rev-parse', 'HEAD'], command).trim();
    assert.ok(commit && /^[a-f0-9]{40}$/.test(commit), 'Missing source commit');
    return commit;
}

function artifactReader(root: string, repo: string, run: string) {
    const api = 'repos/' + repo + '/actions/';
    const misses = new Map<number, number>();
    return (name: string) => {
        const path = api + 'runs/' + run + '/artifacts?name=' + name;
        const { artifacts } = JSON.parse(execFileSync('gh', ['api', path], command));
        if (artifacts.length === 0) return;
        assert.equal(artifacts.length, 1);
        const [artifact] = artifacts;
        assert.equal(artifact.name, name);
        assert.ok(Number.isSafeInteger(artifact.id));
        // Listing all artifacts a second time can miss a newly published reply.
        const url = api + 'artifacts/' + artifact.id + '/zip';
        const result = spawnSync('gh', ['api', url], { ...command, encoding: 'buffer' });
        if (result.error) throw result.error;
        if (result.status !== 0) {
            // The list can also become visible before the archive. Let the
            // normal receive loop wait between attempts, without resending.
            const message = result.stderr.toString().trim();
            const count = misses.get(artifact.id) ?? 0;
            if (message.includes('(HTTP 404)') && count < 4) {
                misses.set(artifact.id, count + 1);
                console.log('Waiting for listed artifact', name, count + 1);
                return;
            }
            throw Error('Cannot download ' + name + ': ' + message);
        }
        misses.delete(artifact.id);
        const zip = result.stdout;
        assert.equal('sha256:' + createHash('sha256').update(zip).digest('hex'), artifact.digest);
        const archive = join(root, name + '.zip');
        writeFileSync(archive, zip, { flag: 'wx' });
        assert.equal(execFileSync('unzip', ['-Z1', archive], command).trim(), name);
        return execFileSync('unzip', ['-p', archive, name], command);
    };
}

// The host publishes only generated test inputs on a new, data-only ref.
// The runner has read access and supplies its replies as short-lived artifacts.
function host(root: string, repo: string, run: string, ref: string): Transport {
    const url = 'https://github.com/' + repo + '.git';
    const out = join(root, 'inputs');
    mkdirSync(out);
    const git = (...args: string[]) => execFileSync('git', args, { ...command, cwd: out, stdio: 'pipe' }).trim();
    git('init', '--quiet', '--initial-branch=inputs');
    git('config', 'user.name', 'Storage fixtures');
    git('config', 'user.email', 'fixtures@example.invalid');
    return {
        async send(name, body) {
            writeFileSync(join(out, name), body, { flag: 'wx' });
            git('add', '--', name);
            git('commit', '--quiet', '-m', 'Add synthetic ' + name);
            git('push', '--quiet', url, 'HEAD:' + ref);
        },
        read: process.env.EXCHANGE_REPLIES ? disk(process.env.EXCHANGE_REPLIES).read : artifactReader(root, repo, run)
    };
}

function readInputs(root: string, repo: string, ref: string): Transport['read'] {
    const cwd = join(root, 'inputs.git');
    mkdirSync(cwd);
    const git = (...args: string[]) => execFileSync('git', args, { ...command, cwd }).trim();
    git('init', '--quiet', '--bare');
    git('remote', 'add', 'origin', 'https://github.com/' + repo + '.git');
    let last: string | undefined;
    return name => {
        const tip = git('ls-remote', '--heads', 'origin', ref).split('\t')[0];
        if (!tip) return;
        if (tip !== last) {
            git('fetch', '--quiet', '--no-tags', 'origin', ref);
            last = git('rev-parse', 'FETCH_HEAD');
        }
        if (!git('ls-tree', '--name-only', last, '--', name)) return;
        return git('show', last + ':' + name);
    };
}

function runner(root: string, read: Transport['read']): Transport {
    const sdk = process.env.EXCHANGE_ARTIFACT_SDK;
    assert.ok(sdk && process.env.GITHUB_ACTIONS === 'true');
    return {
        async send(name, body) {
            const path = join(root, name);
            writeFileSync(path, body, { flag: 'wx' });
            // A Headless receiver runs under Bun. The Actions SDK still runs under Node.
            execFileSync('node', [join(sdk, 'upload.mjs'), name, root], {
                timeout: 60_000, stdio: 'inherit'
            });
        },
        read
    };
}

function mailbox(root: string, pair: string, sender: string) {
    const { EXCHANGE_LOCAL: local, EXCHANGE_RUN: run, EXCHANGE_ATTEMPT: attempt, EXCHANGE_REPO: repo } = process.env;
    let transport: Transport;
    if (local) {
        transport = disk(local);
    } else {
        assert.ok(run && /^[1-9]\d*$/.test(run) && attempt && /^[1-9]\d*$/.test(attempt));
        assert.ok(repo && /^[\w.-]+\/[\w.-]+$/.test(repo));
        const ref = 'refs/heads/ci/storage-input-' + run + '-' + attempt + '-' + pair;
        if (pair === 'x64' || pair === 'arm64') {
            transport = sender === 'host' ? host(root, repo, run, ref) : runner(root, readInputs(root, repo, ref));
        } else {
            transport = runner(root, artifactReader(root, repo, run));
        }
    }
    const prefix = 'fixture-' + (run ?? 'local') + '-' + (attempt ?? '1') + '-' + pair + '-';
    function filename(author: string, stage: string) {
        assert.match(stage, /^[a-z0-9-]+$/);
        return prefix + author + '-' + stage + '.json';
    }
    return {
        async send(stage: string, value: unknown) {
            const body = JSON.stringify(value);
            assert.ok(body.length < 128 * 1024, 'Unexpected fixture size');
            await transport.send(filename(sender, stage), body);
            console.log(sender, 'sent', stage, body.length);
        },
        async receive<T>(author: string, stage: string): Promise<T> {
            const name = filename(author, stage);
            const deadline = Date.now() + (local ? 45_000 : 300_000);
            do {
                const body = transport.read(name);
                if (body !== undefined) {
                    assert.ok(body.length < 128 * 1024, 'Unexpected fixture size');
                    console.log(sender, 'received', stage, 'from', author, body.length);
                    return JSON.parse(body);
                }
                await delay(local ? 100 : 3_000);
            } while (Date.now() < deadline);
            throw Error('Timed out waiting for ' + name);
        }
    };
}

export function channel(root: string, side: Side) {
    const pair = process.env.EXCHANGE_PAIR ?? 'local';
    assert.ok(process.env.EXCHANGE_LOCAL || headlessBrowser(pair) || ['x64', 'arm64', 'actions', 'reverse'].includes(pair));
    const box = mailbox(root, pair, side);
    return {
        send: box.send,
        receive: <T>(stage: string) => box.receive<T>(side === 'host' ? 'runner' : 'host', stage)
    };
}

export function groupMember() {
    const { EXCHANGE_SIZE: size, EXCHANGE_INDEX: index } = process.env;
    if (!size && !index) return;
    assert.ok(size === '3' || size === '4', 'Expected three or four editors');
    assert.ok(index && /^[0-3]$/.test(index) && Number(index) < Number(size), 'Invalid editor index');
    return { size: Number(size), index: Number(index) };
}

export function groupChannel(root: string) {
    const member = groupMember();
    assert.ok(member, 'Missing group settings');
    const { size, index } = member;
    mkdirSync(root, { recursive: true });
    const box = mailbox(root, 'group' + size, String(index));
    return {
        size, index, send: box.send,
        receive<T>(author: number, stage: string) {
            assert.ok(Number.isInteger(author) && author >= 0 && author < size && author !== index);
            return box.receive<T>(String(author), stage);
        }
    };
}

export type Channel = ReturnType<typeof channel>;
