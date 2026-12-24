import ma = require('azure-pipelines-task-lib/mock-answer');
import tmrm = require('azure-pipelines-task-lib/mock-run');
import path = require('path');

const tp = path.join(__dirname, 'RunInstaller.js');
const tr: tmrm.TaskMockRunner = new tmrm.TaskMockRunner(tp);

tr.setInput('packerVersion', '1.12.0');
tr.setInput('downloadSource', 'hashicorp');
tr.setInput('requireGpgSignature', 'true');

tr.registerMock('os', {
    type: () => 'Linux',
    arch: () => 'x64',
    tmpdir: () => '/tmp'
});

tr.registerMock('dns', {
    promises: {
        lookup: async (_host: string, _opts: unknown) => [{ address: '93.184.216.34', family: 4 }]
    }
});

tr.registerMock('./http-client', {
    downloadToFile: async () => { },
    fetchJson: async (url: string) => { throw new Error('Unexpected fetchJson: ' + url); },
    fetchText: async (url: string) => {
        if (url.includes('SHA256SUMS')) {
            return `aabbccdd  packer_1.12.0_linux_amd64.zip\n`;
        }
        throw new Error('Unexpected fetchText URL: ' + url);
    }
});

tr.registerMock('undici', { ProxyAgent: class { } });

tr.registerMock('./gpg-verifier', {
    // Simulates required GPG verification with a missing .sig file
    verifyGpgSignature: async (_sha256SumsContent: string, signatureUrl: string, required: boolean) => {
        if (required) {
            throw new Error(`GPG signature file unavailable (${signatureUrl}) and signature verification is required.`);
        }
    }
});

tr.registerMock('fs', {
    chmodSync: (_path: string, _mode: string) => { },
    readFileSync: (_path: string) => Buffer.from('fake-zip-content')
});

tr.registerMock('azure-pipelines-tool-lib/tool', {
    findLocalTool: (_toolName: string, _version: string) => null,
    downloadTool: async (_url: string, _fileName: string) => '/tmp/packer.zip',
    extractZip: async () => { throw new Error('Should not extract when GPG required but missing'); },
    cacheDir: async () => { throw new Error('Should not cache'); },
    cleanVersion: (version: string) => version,
    prependPath: (_toolPath: string) => { }
});

const a: ma.TaskLibAnswers = {};
tr.setAnswers(a);
tr.run();
