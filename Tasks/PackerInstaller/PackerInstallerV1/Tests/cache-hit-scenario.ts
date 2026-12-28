import tmrm = require('azure-pipelines-task-lib/mock-run');
import path = require('path');

const RECORDED = 'c'.repeat(64);

/**
 * Runs the installer against a cached binary whose hash record is present and matches,
 * so the only thing that varies is HOW that binary was verified earlier (#136).
 * `trust: undefined` is an entry left by an installer version that did not record it.
 */
export function runCacheHit(options: {
    inputs: Record<string, string>;
    trust?: { signed: boolean; sources: string[] };
    freshBinary?: string;
}): void {
    const tr = new tmrm.TaskMockRunner(path.join(__dirname, 'RunInstaller.js'));
    tr.setInput('packerVersion', '1.12.0');
    for (const [name, value] of Object.entries(options.inputs)) tr.setInput(name, value);

    tr.registerMock('os', { type: () => 'Linux', arch: () => 'x64', tmpdir: () => '/tmp' });
    tr.registerMock('dns', { promises: { lookup: async () => [{ address: '93.184.216.34', family: 4 }] } });
    tr.registerMock('undici', { ProxyAgent: class { } });
    tr.registerMock('./http-client', {
        fetchJson: async (url: string) => { throw new Error('Unexpected fetchJson: ' + url); },
        fetchText: async () => `${RECORDED}  packer_1.12.0_linux_amd64.zip\n`,
        fetchTextAllow404: async () => `${RECORDED}  packer_1.12.0_linux_amd64.zip\n`,
        downloadToFile: async (url: string) => { console.log('DOWNLOADED:' + url); },
    });
    tr.registerMock('./gpg-verifier', {
        verifyGpgSignature: async () => { console.log('GPG_CHECKED'); return true; },
    });
    tr.registerMock('fs', {
        readdirSync: () => [],
        chmodSync: () => { },
        statSync: () => ({ size: 100 }),
        existsSync: (p: string) => p === '/tmp/packer-cached.packer.sha256',
        readFileSync: (p: string) => {
            if (p === '/tmp/packer-cached.packer.sha256') return RECORDED;
            if (p === '/tmp/packer-cached.packer.trust.json') {
                if (!options.trust) throw new Error('ENOENT');
                return JSON.stringify({ sha256: RECORDED, ...options.trust });
            }
            if (p === '/tmp/packer-fresh/packer') return options.freshBinary ?? 'good';
            return 'good';
        },
        writeFileSync: (p: string, data: string) => { console.log(`WROTE:${p.replace(/\..{36}\.tmp$|\.test-uuid\.tmp$/, '')}:${data}`); },
        renameSync: () => { },
        unlinkSync: () => { },
    });
    tr.registerMock('crypto', {
        randomUUID: () => 'test-uuid',
        createHash: () => {
            let seen = '';
            const hash = {
                update(data: unknown) { seen = String(data); return hash; },
                digest: () => (seen === 'good' ? RECORDED : 'f'.repeat(64)),
            };
            return hash;
        },
    });
    tr.registerMock('azure-pipelines-tool-lib/tool', {
        findLocalTool: () => '/tmp/packer-cached',
        extractZip: async () => '/tmp/packer-fresh',
        cacheDir: async () => { throw new Error('must not re-cache on a cache hit'); },
        cleanVersion: (v: string) => v,
        prependPath: () => { },
    });
    tr.setAnswers({
        find: {
            '/tmp/packer-cached': ['/tmp/packer-cached/packer'],
            '/tmp/packer-fresh': ['/tmp/packer-fresh/packer'],
        },
    });
    tr.run();
}
