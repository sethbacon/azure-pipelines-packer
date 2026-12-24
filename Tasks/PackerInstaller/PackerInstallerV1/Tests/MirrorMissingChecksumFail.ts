import ma = require('azure-pipelines-task-lib/mock-answer');
import tmrm = require('azure-pipelines-task-lib/mock-run');
import path = require('path');

const tp = path.join(__dirname, 'RunInstaller.js');
const tr: tmrm.TaskMockRunner = new tmrm.TaskMockRunner(tp);

tr.setInput('packerVersion', '1.12.0');
tr.setInput('downloadSource', 'mirror');
tr.setInput('mirrorBaseUrl', 'https://artifacts.example.com/hashicorp/packer');
tr.setInput('mirrorAllowedHosts', 'artifacts.example.com'); // no DNS lookup, so the run reaches the check under test
// requireChecksum left unset — must default to fail-closed (true) since #43

tr.registerMock('os', {
    type: () => 'Linux',
    arch: () => 'x64',
    tmpdir: () => '/tmp'
});

tr.registerMock('./http-client', {
    downloadToFile: async () => { },
    fetchJson: async (url: string) => { throw new Error('Mirror path should not call fetchJson: ' + url); },
    // Mirror does not publish a SHA256SUMS file for this version (HTTP 404 -> null).
    fetchTextAllow404: async (_url: string) => null
});

tr.registerMock('undici', { ProxyAgent: class { } });

tr.registerMock('./gpg-verifier', {
    verifyGpgSignature: async () => { /* mirror GPG not required */ }
});

tr.registerMock('azure-pipelines-tool-lib/tool', {
    findLocalTool: (_toolName: string, _version: string) => null,
    downloadTool: async (_url: string, _fileName: string) => '/tmp/packer.zip',
    extractZip: async () => { throw new Error('Should not extract when checksum verification is required and unavailable'); },
    cacheDir: async () => { throw new Error('Should not cache when checksum verification is required and unavailable'); },
    cleanVersion: (version: string) => version,
    prependPath: (_toolPath: string) => { }
});

const a: ma.TaskLibAnswers = {};
tr.setAnswers(a);
tr.run();
