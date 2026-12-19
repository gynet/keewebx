import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const stable = /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const beta = /^v((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))-beta\.([1-9]\d*)$/;

export function webArchiveName(version) {
    // Existing stable deployments expect the historical self-host archive name.
    return (stable.test(version) ? 'keewebx-new-' : 'keewebx-web-') + version;
}

export function releasePlan({ source, versions, tag = '', publishBeta = false, manualTag = '' }) {
    assert.match(source, /^[a-f0-9]{40}$/);
    assert(!(publishBeta && (tag || manualTag)), 'Publish a new Beta from a branch only');
    assert(!(manualTag && tag), 'Select only one release tag');
    if (manualTag) assert.match(manualTag, stable, 'Rebuild only an existing stable tag');
    const embedded = 'v' + versions.app;
    const version = tag || manualTag || (beta.test(embedded) ? embedded : 'dev-' + source.slice(0, 7));
    const match = beta.exec(version);
    if (publishBeta) assert(match, 'Expected a Beta version in package.json');
    if (tag || manualTag) assert(match || stable.test(version), 'Unsupported release tag');
    if (manualTag) assert(!beta.test(embedded), 'A stable rebuild cannot use a Beta source');
    if (match || tag) {
        assert.equal(embedded, version, 'App and release versions differ');
        assert.equal('v' + versions.ui, version, 'UI and release versions differ');
    }
    if (match) assert.equal('v' + versions.cli, version, 'CLI and Beta versions differ');
    return {
        source, version, beta: !!match, publish: !!(tag || manualTag || publishBeta),
        title: match ? 'KeeWebX ' + match[1] + ' Beta ' + match[2] : 'KeeWebX ' + version,
        web: webArchiveName(version)
    };
}

export function releaseArchives(version) {
    const web = webArchiveName(version);
    const files = [web + '.zip', web + '.tar.gz'];
    if (beta.test(version)) {
        for (const platform of ['linux', 'macos']) {
            for (const arch of ['arm64', 'x64']) {
                files.push(['keewebx-headless', version, platform, arch].join('-') + '.tar.gz');
            }
        }
    }
    return files;
}

export function verifyArchives(directory, version) {
    const files = releaseArchives(version);
    const expected = files.flatMap(file => [file, file + '.sha256']).sort();
    assert.deepEqual(readdirSync(directory).sort(), expected, 'Unexpected or missing release files');
    for (const file of files) {
        const archive = join(directory, file);
        assert(statSync(archive).size > 0, 'Empty archive ' + file);
        const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
        assert.equal(readFileSync(archive + '.sha256', 'utf8').trimEnd(), digest + '  ' + file);
    }
    return files;
}

function resolvePlan() {
    const { GITHUB_EVENT_NAME, GITHUB_REF_TYPE, GITHUB_REF_NAME, GITHUB_SHA,
        RELEASE_TAG: manualTag = '', PUBLISH_BETA, GITHUB_OUTPUT } = process.env;
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
    const pushed = GITHUB_EVENT_NAME === 'push';
    assert(pushed ? GITHUB_REF_TYPE === 'tag' : GITHUB_EVENT_NAME === 'workflow_dispatch');
    if (manualTag) assert.match(manualTag, stable);
    if (PUBLISH_BETA === 'true') assert.equal(GITHUB_REF_TYPE, 'branch');
    const source = manualTag ? git('rev-parse', '--verify', 'refs/tags/' + manualTag + '^{commit}') : GITHUB_SHA;
    const versionAt = path => JSON.parse(git('show', source + ':' + path)).version;
    const app = versionAt('package.json');
    // Historical stable rebuilds can predate the current workspace layout.
    const versions = { app };
    if (!manualTag) versions.ui = versionAt('core/ui/package.json');
    if (beta.test('v' + app)) versions.cli = versionAt('companions/headless/package.json');
    const plan = releasePlan({ source, versions, tag: pushed ? GITHUB_REF_NAME : '',
        manualTag, publishBeta: PUBLISH_BETA === 'true' });
    if (plan.publish && plan.beta) {
        const existing = git('tag', '--list', plan.version);
        if (existing) assert.equal(git('rev-parse', 'refs/tags/' + existing + '^{commit}'), source,
            'The Beta tag already identifies another build');
    }
    for (const [key, value] of Object.entries(plan)) appendFileSync(GITHUB_OUTPUT, key + '=' + value + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const [, , command, directory, version] = process.argv;
    if (command === 'plan') resolvePlan();
    else if (command === 'verify') console.log(verifyArchives(directory, version).join('\n'));
    else throw new Error('Use plan or verify <directory> <version>');
}
