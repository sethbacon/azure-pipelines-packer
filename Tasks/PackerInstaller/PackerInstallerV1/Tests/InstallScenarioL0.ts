import * as assert from 'assert';
import * as ttm from 'azure-pipelines-task-lib/mock-test';
import * as path from 'path';
import type { Scenario } from './InstallScenario';
import { VerificationFailure } from '@4cloudguru/pipeline-task-core';
import { describeError, fetchFailure } from '../src/fetch-errors';

/** #579 and #580 item 4: where the installer may fetch from, when it re-verifies, what it prints. */

const PUBLIC = '93.184.216.34';
const REGISTRY = { downloadSource: 'registry', registryUrl: 'https://registry.example.com', registryMirrorName: 'packer' };
const MIRROR = { downloadSource: 'mirror', mirrorBaseUrl: 'https://mirror.example.com/packer', mirrorAllowedHosts: 'mirror.example.com' };
const STORAGE = { downloadUrl: 'https://storage.example.net/packer.zip' };
const INJECTED = '1.12.0\n##vso[task.setvariable variable=injected]yes';
/** Checksum-only, from a source other than the one in use, so this job must verify again. */
const WEAKER = { signed: false, sources: ['somewhere-else'] };
const SIGNED = { signed: true, sources: [] };

type Row = Scenario & {
    what: string;
    fails?: string;
    warns?: string;
    prints?: string;
    never?: string;
};

const ROWS: Row[] = [
    // --- the registry's own host and registryAllowedHosts ---
    {
        what: 'the documented registry setup: only the storage host is listed',
        inputs: { ...REGISTRY, packerVersion: 'latest', registryAllowedHosts: 'storage.example.net' },
        dns: { 'registry.example.com': PUBLIC }, latest: '1.12.0', ...STORAGE, prints: 'DOWNLOADED:https://storage.example.net/',
    },
    {
        what: 'an unlisted registry host on a private address is still refused',
        inputs: { ...REGISTRY, registryAllowedHosts: 'storage.example.net' },
        dns: { 'registry.example.com': '10.0.0.5' }, ...STORAGE, fails: 'RegistryDownloadHostIsPrivate registry.example.com', never: 'JSON:',
    },
    {
        what: 'a listed registry host on a private address is allowed',
        inputs: { ...REGISTRY, registryAllowedHosts: 'storage.example.net,registry.example.com' },
        dns: { 'registry.example.com': '10.0.0.5' }, ...STORAGE, prints: 'DOWNLOADED:https://storage.example.net/',
    },
    {
        what: 'the registry host is not implicitly allowed for the download itself',
        inputs: { ...REGISTRY, registryAllowedHosts: 'storage.example.net' },
        dns: { 'registry.example.com': PUBLIC }, downloadUrl: 'https://registry.example.com/packer.zip', fails: 'RegistryDownloadHostNotAllowed registry.example.com', never: 'DOWNLOADED:',
    },
    // --- the default source behind a proxy ---
    {
        what: 'the default source works on an agent that cannot resolve public names',
        inputs: { downloadSource: 'hashicorp' }, prints: 'DOWNLOADED:https://releases.hashicorp.com/',
    },
    // --- versions reported by a server ---
    {
        what: 'a checkpoint version carrying a logging command is refused and not printed',
        inputs: { packerVersion: 'latest' }, checkpoint: INJECTED, fails: 'not a valid semantic version', never: '\n##vso[task.setvariable variable=injected]',
    },
    {
        what: 'a registry version carrying a logging command is refused and not printed',
        inputs: { ...REGISTRY, packerVersion: 'latest' }, dns: { 'registry.example.com': PUBLIC }, latest: INJECTED,
        fails: 'not a valid semantic version', never: '\n##vso[task.setvariable variable=injected]',
    },
    // --- input values ---
    { what: 'an unknown downloadSource is refused', inputs: { downloadSource: 'Mirror' }, fails: 'Valid values (lower case): hashicorp, registry, mirror', never: 'DOWNLOADED:' },
    {
        what: 'credentials in registryUrl are refused, without showing them',
        inputs: { ...REGISTRY, registryUrl: 'https://svc:s3cr3t-value@registry.example.com' }, fails: 'registryUrl must not carry user:password@', never: 'JSON:',
    },
    {
        what: 'credentials in mirrorBaseUrl are refused, without showing them',
        inputs: { ...MIRROR, mirrorBaseUrl: 'https://svc:s3cr3t-value@mirror.example.com/packer' }, fails: 'mirrorBaseUrl must not carry user:password@', never: 'DOWNLOADED:',
    },
    {
        what: 'credentials in mirrorBaseUrl are refused on a cache hit too',
        inputs: { ...MIRROR, mirrorBaseUrl: 'https://svc:s3cr3t-value@mirror.example.com/packer' }, cached: WEAKER, fails: 'mirrorBaseUrl must not carry user:password@', never: 'DOWNLOADED:',
    },
    // --- when a cached binary is verified again ---
    {
        what: 'requireChecksum=false alone does not skip re-verification on a mirror: the signature is still required',
        inputs: { ...MIRROR, requireChecksum: 'false' }, cached: WEAKER, prints: 'GPG_CHECKED',
    },
    { what: 'requireChecksum=false does not skip re-verification on the default source', inputs: { requireChecksum: 'false' }, cached: WEAKER, prints: 'GPG_CHECKED' },
    {
        what: 'a mirror with both checks off skips re-verification, and says so',
        inputs: { ...MIRROR, requireChecksum: 'false', requireGpgSignature: 'false' }, cached: WEAKER, warns: 'WITHOUT re-verification', never: 'DOWNLOADED:',
    },
    {
        what: 'a registry with requireChecksum=false skips re-verification, and says so',
        inputs: { ...REGISTRY, requireChecksum: 'false' }, dns: { 'registry.example.com': PUBLIC }, cached: WEAKER, warns: 'WITHOUT re-verification', never: 'DOWNLOADED:',
    },
    {
        what: 'an unreachable source degrades to the cached binary, and the warning gives the cause',
        inputs: MIRROR, cached: WEAKER, offline: true, warns: 'connect refused (ECONNREFUSED)',
    },
    {
        what: 'forceOnlineReverification fails when the source is unreachable',
        inputs: { ...MIRROR, forceOnlineReverification: 'true' }, cached: SIGNED, offline: true, fails: 'CachedToolReverificationSourceUnreachable',
    },
    // --- the cause of a failed request ---
    { what: 'a failed default download names the cause', inputs: {}, offline: true, fails: 'fetch failed: connect refused (ECONNREFUSED)' },
    { what: 'a failed mirror download names the cause', inputs: MIRROR, offline: true, fails: 'fetch failed: connect refused (ECONNREFUSED)' },
    {
        what: 'a failed registry request names the URL and the cause',
        inputs: REGISTRY, dns: { 'registry.example.com': PUBLIC }, offline: true, fails: 'Could not fetch https://registry.example.com/terraform/binaries/packer/versions/1.12.0/linux/amd64: fetch failed: connect refused (ECONNREFUSED)',
    },
    { what: 'a failed version lookup names the cause', inputs: { packerVersion: 'latest' }, offline: true, fails: 'connect refused (ECONNREFUSED)' },
];

describe('install scenarios (#579, #580)', function () {
    this.timeout(30000);

    for (const { what, fails, warns, prints, never, ...scenario } of ROWS) {
        it(what, async () => {
            process.env.SCENARIO = JSON.stringify(scenario);
            const tr = new ttm.MockTestRunner(path.join(__dirname, 'InstallScenario.js'));
            try {
                await tr.runAsync();
            } finally {
                delete process.env.SCENARIO;
            }
            const errors = tr.errorIssues.join('\n');
            assert.strictEqual(tr.failed, fails !== undefined, `errors: ${errors}\n${tr.stdout}`);
            if (fails) assert.ok(errors.includes(fails), `expected '${fails}' in: ${errors}`);
            if (warns) assert.ok(tr.warningIssues.some(w => w.includes(warns)), `expected warning '${warns}' in: ${tr.warningIssues.join('\n')}`);
            if (prints) assert.ok(tr.stdout.includes(prints), `expected '${prints}' in: ${tr.stdout}`);
            if (never) assert.ok(!tr.stdout.includes(never), `must not print '${never}': ${tr.stdout}`);
            const visible = tr.stdout.split('\n').filter(line => !line.includes('task.setsecret')).join('\n');
            assert.ok(!visible.includes('s3cr3t-value'), 'a credential reached the log');
        });
    }
});

describe('request errors (#580)', () => {
    it('gives the cause of a real failed fetch', async () => {
        const error = await fetch('http://127.0.0.1:1/').then(() => undefined, (e: unknown) => e);
        assert.match(describeError(error), /^fetch failed: .+/);
    });

    it('reads an AggregateError, whose own message is empty', () => {
        const cause = Object.assign(new AggregateError([new Error('connect ETIMEDOUT 192.0.2.1:443')], ''), { code: 'ETIMEDOUT' });
        assert.strictEqual(describeError(Object.assign(new TypeError('fetch failed'), { cause })), 'fetch failed: connect ETIMEDOUT 192.0.2.1:443');
    });

    it('stops on a circular cause and accepts a non-error', () => {
        const loop: Error & { cause?: unknown } = new Error('loop');
        loop.cause = loop;
        assert.strictEqual(describeError(loop), 'loop');
        assert.strictEqual(describeError('text'), 'text');
    });

    it('keeps a VerificationFailure, and hides credentials and query strings in the URL', () => {
        const failure = new VerificationFailure('bad signature');
        assert.throws(() => fetchFailure('https://example.com/x')(failure), (e) => e === failure);
        assert.throws(() => fetchFailure('https://u:p4ss@example.com/x?sig=t0ken')(new Error('boom')), (e: Error) =>
            e.message.includes('example.com/x') && e.message.includes('boom') && !e.message.includes('p4ss') && !e.message.includes('t0ken'));
    });
});
