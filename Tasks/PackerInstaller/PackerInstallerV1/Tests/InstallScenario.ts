import tmrm = require('azure-pipelines-task-lib/mock-run');
import crypto = require('crypto');
import path = require('path');
import semver = require('semver');

/**
 * One fresh install or cache hit, described by the SCENARIO environment variable that
 * InstallScenarioL0.ts sets. Requests ask the real authorizeHost callback about their own
 * host first, as the real client does.
 */
export interface Scenario {
    inputs: Record<string, string>;
    /** Address per host. A host that is not listed does not resolve. */
    dns?: Record<string, string>;
    checkpoint?: string;
    latest?: string;
    downloadUrl?: string;
    /** The download is redirected to this host. */
    redirect?: string;
    /** How a cached binary was verified; absent means nothing is cached. */
    cached?: { signed: boolean; sources: string[] };
    offline?: boolean;
    /** Every request ends in this error of the shared client. */
    httpError?: { message: string; retryable: boolean };
    /** The checksum the registry gives. */
    sha256?: string;
    /** Served as the signature file, to the real verifier. */
    signatureFile?: string;
}

type Authorize = ((hostname: string) => Promise<void>) | undefined;

const scenario = JSON.parse(process.env.SCENARIO!) as Scenario;
// Every file is 'packer' here, so this is the hash of the archive, the cached binary and the new one.
const HASH = crypto.createHash('sha256').update('packer').digest('hex');
const SUMS = `${HASH}  packer_1.12.0_linux_amd64.zip\n`;

const tr = new tmrm.TaskMockRunner(path.join(__dirname, 'RunInstaller.js'));
tr.setInput('packerVersion', '1.12.0');
for (const [name, value] of Object.entries(scenario.inputs)) tr.setInput(name, value);

tr.registerMock('os', { type: () => 'Linux', arch: () => 'x64', tmpdir: () => '/tmp' });
tr.registerMock('dns', {
    promises: {
        lookup: async (host: string) => {
            const address = scenario.dns?.[host];
            if (!address) throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
            return [{ address, family: 4 }];
        },
    },
});
tr.registerMock('undici', { ProxyAgent: class { } });

async function request(kind: string, url: string, authorize: Authorize): Promise<void> {
    await authorize?.(new URL(url).hostname);
    console.log(`${kind}:${url}`);
    if (scenario.offline) throw Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }) });
    if (scenario.httpError) {
        // Loaded here and not at the top: loaded before the mocks, the package keeps the real dns.
        const { HttpError } = await import('@4cloudguru/pipeline-task-core');
        throw new HttpError(scenario.httpError.message, scenario.httpError.retryable);
    }
}
tr.registerMock('./http-client', {
    fetchJson: async (url: string) => {
        await request('JSON', url, undefined);
        if (url.startsWith('https://checkpoint-api.hashicorp.com/')) return { current_version: scenario.checkpoint };
        if (url.endsWith('/versions/latest')) return { version: scenario.latest };
        return { download_url: scenario.downloadUrl, sha256: scenario.sha256 ?? HASH };
    },
    fetchText: async (url: string) => { await request('TEXT', url, undefined); return SUMS; },
    fetchTextAllow404: async (url: string) => { await request('TEXT', url, undefined); return SUMS; },
    fetchBufferAllow404: async (url: string) => { await request('SIGNATURE', url, undefined); return Buffer.from(scenario.signatureFile!); },
    downloadToFile: async (url: string, _to: string, _ms: number, authorize: Authorize) => {
        await request('DOWNLOADED', url, authorize);
        if (scenario.redirect) await request('DOWNLOADED', `https://${scenario.redirect}/packer.zip`, authorize);
    },
});
if (scenario.signatureFile === undefined) {
    tr.registerMock('./gpg-verifier', {
        verifyGpgSignature: async () => { console.log('GPG_CHECKED'); return true; },
    });
}
tr.registerMock('fs', {
    readdirSync: () => [],
    chmodSync: () => { },
    statSync: () => ({ size: 100 }),
    existsSync: (p: string) => p === '/tmp/packer-cached.packer.sha256',
    readFileSync: (p: string) => {
        if (p.endsWith('.sha256')) return HASH;
        if (p.endsWith('.trust.json')) return JSON.stringify({ sha256: HASH, ...scenario.cached });
        return Buffer.from('packer');
    },
    writeFileSync: () => { },
    renameSync: () => { },
    unlinkSync: () => { },
    promises: { unlink: async (p: string) => { console.log(`DELETED:${p}`); } },
});
tr.registerMock('azure-pipelines-tool-lib/tool', {
    findLocalTool: () => (scenario.cached ? '/tmp/packer-cached' : null),
    extractZip: async () => '/tmp/packer-fresh',
    cacheDir: async () => '/tmp/packer-cached',
    cleanVersion: (v: string) => semver.clean(v) ?? '', // what the real one returns
    prependPath: () => { },
});
tr.setAnswers({
    find: {
        '/tmp/packer-cached': ['/tmp/packer-cached/packer'],
        '/tmp/packer-fresh': ['/tmp/packer-fresh/packer'],
    },
});
tr.run();
