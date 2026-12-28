import ma = require('azure-pipelines-task-lib/mock-answer');
import tmrm = require('azure-pipelines-task-lib/mock-run');
import crypto = require('crypto');
import path = require('path');

const tp = path.join(__dirname, 'RunInstaller.js');
const tr: tmrm.TaskMockRunner = new tmrm.TaskMockRunner(tp);

tr.setInput('packerVersion', '1.12.0');
tr.setInput('downloadSource', 'hashicorp');

tr.registerMock('os', {
    type: () => 'Linux',
    arch: () => 'x64'
});

tr.registerMock('dns', {
    promises: {
        lookup: async (_host: string, _opts: unknown) => [{ address: '93.184.216.34', family: 4 }]
    }
});

tr.registerMock('./http-client', {
    fetchJson: async (url: string) => { throw new Error('Should not fetch on cache hit: ' + url); },
    fetchText: async (url: string) => { throw new Error('Should not fetch on cache hit: ' + url); }
});

tr.registerMock('undici', { ProxyAgent: class { } });

tr.registerMock('./gpg-verifier', {
    verifyGpgSignature: async () => { throw new Error('Should not verify on cache hit'); }
});

// The binary was cached by a job that verified its signature.
const sha256 = crypto.createHash('sha256').update('cached-binary').digest('hex');
tr.registerMock('fs', {
    chmodSync: (_path: string, _mode: string) => { },
    existsSync: (_path: string) => true,
    statSync: (_path: string) => ({ size: 100 }),
    readFileSync: (file: string) => {
        if (file.endsWith('.sha256')) return sha256;
        if (file.endsWith('.trust.json')) return JSON.stringify({ sha256, signed: true, sources: ['hashicorp'] });
        return Buffer.from('cached-binary');
    }
});

tr.registerMock('azure-pipelines-tool-lib/tool', {
    // Cache hit — returns a cached path so download/verify are skipped entirely
    findLocalTool: (_toolName: string, _version: string) => '/tmp/packer-cached',
    downloadTool: async (_url: string, _fileName: string) => { throw new Error('Should not download on cache hit'); },
    extractZip: async (_zipPath: string) => { throw new Error('Should not extract on cache hit'); },
    cacheDir: async () => { throw new Error('Should not cache on cache hit'); },
    cleanVersion: (version: string) => version,
    prependPath: (_toolPath: string) => { }
});

const a: ma.TaskLibAnswers = {
    'find': {
        '/tmp/packer-cached': ['/tmp/packer-cached/packer']
    }
};

tr.setAnswers(a);
tr.run();
