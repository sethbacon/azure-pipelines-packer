import * as assert from 'assert';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as ttm from 'azure-pipelines-task-lib/mock-test';
import * as path from 'path';
import type { Scenario } from './InstallScenario';
import { HttpError, VerificationFailure } from '@4cloudguru/pipeline-task-core';
import { describeError, fetchFailure, isSourceUnreachable, reworded } from '../src/fetch-errors';
import { fetchText } from '../src/http-client';
import { verifyGpgSignature } from '../src/gpg-verifier';

/** #579, #580 item 4 and #334: where the installer may fetch from, when it re-verifies, what it prints. */

const PUBLIC = '93.184.216.34';
const REGISTRY = { downloadSource: 'registry', registryUrl: 'https://registry.example.com', registryMirrorName: 'packer' };
const MIRROR = { downloadSource: 'mirror', mirrorBaseUrl: 'https://mirror.example.com/packer', mirrorAllowedHosts: 'mirror.example.com' };
const STORAGE = { downloadUrl: 'https://storage.example.net/packer.zip' };
const INJECTED = '1.12.0\n##vso[task.setvariable variable=injected]yes';
/** Checksum-only, from a source other than the one in use, so this job must verify again. */
const WEAKER = { signed: false, sources: ['somewhere-else'] };
const SIGNED = { signed: true, sources: [] };
const REGISTRY_HIT = { inputs: { ...REGISTRY, registryAllowedHosts: 'storage.example.net' }, dns: { 'registry.example.com': PUBLIC }, cached: WEAKER };
const LOGIN_PAGE = '<!DOCTYPE html><html><body>Sign in</body></html>';
const status = (code: number) => ({ message: `Failed to fetch: HTTP ${code}`, retryable: code >= 500 || code === 429 });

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
    // --- the same for the other sources, and for a redirect ---
    { what: 'a mirror on a private address is refused', inputs: { ...MIRROR, mirrorAllowedHosts: '' }, dns: { 'mirror.example.com': '10.0.0.5' }, fails: 'MirrorDownloadHostIsPrivate mirror.example.com', never: 'DOWNLOADED:' },
    {
        what: 'slashes at the end of mirrorBaseUrl are not doubled', inputs: { ...MIRROR, mirrorBaseUrl: 'https://mirror.example.com/packer//' },
        dns: { 'mirror.example.com': PUBLIC }, prints: 'DOWNLOADED:https://mirror.example.com/packer/1.12.0/', never: 'packer//1.12.0',
    },
    { what: 'a mirror may not redirect to an unlisted host', inputs: MIRROR, redirect: 'cdn.example.net', fails: 'MirrorDownloadHostNotAllowed cdn.example.net', never: 'DOWNLOADED:https://cdn' },
    { what: 'the default source may not redirect to a private address', inputs: {}, redirect: '169.254.169.254', fails: 'HashiCorpDownloadHostIsPrivate 169.254.169.254', never: 'DOWNLOADED:https://169' },
    // --- a download that fails verification ---
    {
        what: 'a download with the wrong checksum is deleted',
        inputs: { ...REGISTRY, registryAllowedHosts: 'storage.example.net' }, dns: { 'registry.example.com': PUBLIC }, ...STORAGE, sha256: '0'.repeat(64),
        fails: 'Sha256VerificationFailed', prints: 'DELETED:',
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
    // --- registryUrl on a cache hit ---
    { what: 'an offline agent uses a verified cached version from a registry it cannot look up', inputs: REGISTRY, cached: SIGNED, offline: true, never: 'JSON:' },
    { what: 'the same with a checksum-only entry from that registry', inputs: REGISTRY, cached: { signed: false, sources: ['registry:https://registry.example.com#packer'] }, offline: true, never: 'JSON:' },
    { what: 'a cached version that must be verified again is used when the registry cannot be looked up', inputs: REGISTRY, cached: WEAKER, warns: 'getaddrinfo ENOTFOUND registry.example.com', never: 'JSON:' },
    { what: 'latest still needs the registry', inputs: { ...REGISTRY, packerVersion: 'latest' }, cached: SIGNED, fails: 'getaddrinfo ENOTFOUND registry.example.com', never: 'JSON:' },
    {
        what: 'latest does not ask a registry on a private address',
        inputs: { ...REGISTRY, packerVersion: 'latest' }, dns: { 'registry.example.com': '10.0.0.5' }, cached: SIGNED, latest: '1.12.0', fails: 'RegistryDownloadHostIsPrivate registry.example.com', never: 'JSON:',
    },
    {
        what: 'a re-check does not ask a registry on a private address, and does not count it as unreachable',
        inputs: REGISTRY, dns: { 'registry.example.com': '10.0.0.5' }, cached: WEAKER, ...STORAGE, fails: 'RegistryDownloadHostIsPrivate registry.example.com', never: 'JSON:',
    },
    {
        what: 'credentials in registryUrl are refused on a cache hit too',
        inputs: { ...REGISTRY, registryUrl: 'https://svc:s3cr3t-value@registry.example.com' }, cached: SIGNED, fails: 'registryUrl must not carry user:password@',
    },
    // --- a source that answers, but with something that cannot be used, is not unreachable (#334) ---
    { what: 'a cache hit fails when the signature file is a login page', inputs: {}, cached: WEAKER, signatureFile: LOGIN_PAGE, fails: 'could not be read as a signature' },
    { what: 'a cache hit fails when the registry gives a malformed checksum', ...REGISTRY_HIT, ...STORAGE, sha256: 'not-a-checksum', fails: 'malformed sha256', never: 'DOWNLOADED:' },
    { what: 'a cache hit fails when the registry gives no download URL', ...REGISTRY_HIT, fails: 'missing download_url', never: 'DOWNLOADED:' },
    { what: 'a cache hit fails when the registry gives an http download URL', ...REGISTRY_HIT, downloadUrl: 'http://storage.example.net/packer.zip', fails: 'InsecureUrlRejected', never: 'DOWNLOADED:' },
    { what: 'a cache hit fails when the registry sends the download to a host that is not allowed', ...REGISTRY_HIT, downloadUrl: 'https://other.example.net/packer.zip', fails: 'RegistryDownloadHostNotAllowed other.example.net', never: 'DOWNLOADED:' },
    { what: 'a cache hit fails when the default source refuses the download', inputs: {}, cached: WEAKER, httpError: status(403), fails: 'HTTP 403' },
    { what: 'a cache hit fails when the mirror no longer has the version', inputs: MIRROR, cached: WEAKER, httpError: status(404), fails: 'HTTP 404' },
    { what: 'a cache hit fails when the registry refuses the request', ...REGISTRY_HIT, httpError: status(401), fails: 'HTTP 401' },
    { what: 'a cache hit is used when the source has a server error', inputs: {}, cached: WEAKER, httpError: status(503), warns: 'HTTP 503' },
    { what: 'a cache hit is used when the registry limits requests', ...REGISTRY_HIT, httpError: status(429), warns: 'HTTP 429' },
    { what: 'a cache hit is used when the download host does not resolve', ...REGISTRY_HIT, inputs: REGISTRY, ...STORAGE, warns: 'getaddrinfo ENOTFOUND storage.example.net' },
    {
        what: 'requireOnlineReverification fails when the source has a server error',
        inputs: { ...MIRROR, requireOnlineReverification: 'true' }, cached: WEAKER, httpError: status(503), fails: 'CachedToolReverificationSourceUnreachable',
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

describe('which errors mean that the source is unreachable (#334)', function () {
    this.timeout(30000);

    async function withFetch<T>(fake: typeof fetch, run: () => Promise<T>): Promise<T> {
        const original = globalThis.fetch;
        globalThis.fetch = fake;
        try { return await run(); } finally { globalThis.fetch = original; }
    }
    const failureOf = (run: Promise<unknown>) => run.then(() => assert.fail('expected a rejection'), (e: unknown) => e);

    it('a real refused connection, and a real answer that breaks off, through the shared client', async () => {
        const server = http.createServer((_req, res) => { res.writeHead(200, { 'content-length': '100' }); res.write('part', () => res.destroy()); });
        await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
        const real = globalThis.fetch;
        const port = (server.address() as AddressInfo).port;
        // A port that was just closed. fetch() never tries a low one such as 1: it blocks it itself.
        const closed = http.createServer();
        await new Promise<void>(resolve => closed.listen(0, '127.0.0.1', resolve));
        const closedPort = (closed.address() as AddressInfo).port;
        await new Promise(resolve => closed.close(resolve));
        try {
            for (const [target, cause] of [[`http://127.0.0.1:${closedPort}/`, 'ECONNREFUSED'], [`http://127.0.0.1:${port}/`, '']]) {
                const error = await withFetch(((_url: string, init: RequestInit) => real(target, init)) as typeof fetch,
                    () => failureOf(fetchText('https://releases.example.com/x').catch(fetchFailure('https://releases.example.com/x'))));
                assert.ok(isSourceUnreachable(error) && String(error).includes(cause), `${target}: ${String(error)}`);
            }
        } finally {
            server.close();
        }
    });

    it('a server error does and a refusal does not, through the shared client', async () => {
        for (const [code, expected] of [[503, true], [429, true], [404, false], [403, false], [302, false]] as const) {
            const headers: Record<string, string> = code === 302 ? { location: 'https://login.example.net/' } : code === 429 ? { 'retry-after': '0' } : {};
            const error = await withFetch((async () => new Response('', { status: code, headers })) as unknown as typeof fetch,
                () => failureOf(fetchText('https://releases.example.com/x').catch(fetchFailure('https://releases.example.com/x'))));
            assert.strictEqual(isSourceUnreachable(error), expected, `HTTP ${code}: ${String(error)}`);
        }
    });

    it('a failed lookup does, also when the shared client re-threw it for a redirect', () => {
        assert.ok(isSourceUnreachable(new HttpError('getaddrinfo EAI_AGAIN cdn.example.net', false)));
    });

    it('a mistake in the code, an invalid URL, a full disk and a non-error do not', () => {
        for (const other of [new TypeError('x is not a function'), new TypeError('Invalid URL'), new Error('ENOSPC: no space left on device'), new VerificationFailure('bad'), 'fetch failed', undefined]) {
            assert.strictEqual(isSourceUnreachable(other), false, String(other));
        }
    });

    it('a new message keeps the answer', () => {
        assert.ok(isSourceUnreachable(reworded(new TypeError('fetch failed'), 'Download failed')));
        assert.ok(!isSourceUnreachable(reworded(new Error('HTTP 404'), 'Download failed: fetch failed')));
    });

    it('a signature file that is not a signature is a verification failure', async () => {
        const page = '<!DOCTYPE html><html><body>Sign in</body></html>';
        const error = await withFetch((async () => new Response(page)) as unknown as typeof fetch,
            () => failureOf(verifyGpgSignature('sums', 'https://releases.example.com/SHA256SUMS.sig', false)));
        assert.ok(error instanceof VerificationFailure, String(error));
        assert.match(error.message, /SHA256SUMS\.sig could not be read as a signature/);
    });
});
