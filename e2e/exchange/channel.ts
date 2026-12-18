import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

type Side = 'host' | 'runner';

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

function readInputs(ref: string): Transport['read'] {
    const git = (...args: string[]) => execFileSync('git', args, command).trim();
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
            execFileSync(process.execPath, [join(sdk, 'upload.mjs'), name, root], {
                timeout: 60_000, stdio: 'inherit'
            });
        },
        read
    };
}

export function channel(root: string, side: Side) {
    const { EXCHANGE_LOCAL: local, EXCHANGE_RUN: run, EXCHANGE_ATTEMPT: attempt, EXCHANGE_REPO: repo } = process.env;
    const pair = process.env.EXCHANGE_PAIR ?? 'local';
    assert.ok(local || ['x64', 'arm64', 'actions', 'reverse'].includes(pair));
    let transport: Transport;
    if (local) {
        transport = disk(local);
    } else {
        assert.ok(run && /^[1-9]\d*$/.test(run) && attempt && /^[1-9]\d*$/.test(attempt));
        assert.ok(repo && /^[\w.-]+\/[\w.-]+$/.test(repo));
        const ref = 'refs/heads/ci/storage-input-' + run + '-' + attempt + '-' + pair;
        if (pair === 'actions' || pair === 'reverse') transport = runner(root, artifactReader(root, repo, run));
        else transport = side === 'host' ? host(root, repo, run, ref) : runner(root, readInputs(ref));
    }
    const prefix = 'fixture-' + (run ?? 'local') + '-' + (attempt ?? '1') + '-' + pair + '-';
    function filename(sender: Side, stage: string) {
        assert.match(stage, /^[a-z0-9-]+$/);
        return prefix + sender + '-' + stage + '.json';
    }
    return {
        async send(stage: string, value: unknown) {
            const body = JSON.stringify(value);
            assert.ok(body.length < 128 * 1024, 'Unexpected fixture size');
            await transport.send(filename(side, stage), body);
            console.log(side, 'sent', stage, body.length);
        },
        async receive<T>(stage: string): Promise<T> {
            const name = filename(side === 'host' ? 'runner' : 'host', stage);
            const deadline = Date.now() + (local ? 45_000 : 300_000);
            do {
                const body = transport.read(name);
                if (body !== undefined) {
                    assert.ok(body.length < 128 * 1024, 'Unexpected fixture size');
                    console.log(side, 'received', stage, body.length);
                    return JSON.parse(body);
                }
                await delay(local ? 100 : 3_000);
            } while (Date.now() < deadline);
            throw Error('Timed out waiting for ' + name);
        }
    };
}

export type Channel = ReturnType<typeof channel>;
