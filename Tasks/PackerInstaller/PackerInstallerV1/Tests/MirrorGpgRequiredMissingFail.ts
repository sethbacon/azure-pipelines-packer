import ma = require('azure-pipelines-task-lib/mock-answer');
import tmrm = require('azure-pipelines-task-lib/mock-run');
import path = require('path');

// #65: the mirror path now honors requireGpgSignature (previously the toggle was
// inert on this path). With requireGpgSignature=true (default) and the .sig
// genuinely absent (404), the install must FAIL. Uses the REAL gpg-verifier; only
// its fetchBufferAllow404 dependency (the .sig fetch) resolves to null.
const tp = path.join(__dirname, 'RunInstaller.js');
const tr: tmrm.TaskMockRunner = new tmrm.TaskMockRunner(tp);

const EXPECTED_SHA256 = 'aabbccdd00112233aabbccdd00112233aabbccdd00112233aabbccdd00112233';

tr.setInput('packerVersion', '1.12.0');
tr.setInput('downloadSource', 'mirror');
tr.setInput('mirrorBaseUrl', 'https://artifacts.example.com/hashicorp/packer');
tr.setInput('mirrorAllowedHosts', 'artifacts.example.com'); // no DNS lookup, so the run reaches the check under test
// requireGpgSignature left unset -> defaults to true (fail-closed).

tr.registerMock('os', { type: () => 'Linux', arch: () => 'x64', tmpdir: () => '/tmp' });

tr.registerMock('./http-client', {
    downloadToFile: async () => { },
    fetchJson: async (url: string) => { throw new Error('Mirror path should not call fetchJson: ' + url); },
    fetchTextAllow404: async (_url: string) => `${EXPECTED_SHA256}  packer_1.12.0_linux_amd64.zip\n`,
    // .sig genuinely absent (404) -> real gpg-verifier with requireGpg=true must throw.
    fetchBufferAllow404: async (_url: string) => null
});

tr.registerMock('undici', { ProxyAgent: class { } });
tr.registerMock('fs', {
    chmodSync: (_p: string, _m: string) => { },
    readFileSync: (_p: string) => Buffer.from('fake-zip-content')
});
tr.registerMock('azure-pipelines-tool-lib/tool', {
    findLocalTool: (_t: string, _v: string) => null,
    downloadTool: async (_url: string, _fileName: string) => '/tmp/packer.zip',
    extractZip: async () => { throw new Error('Should not extract when required GPG verification cannot be performed'); },
    cacheDir: async () => { throw new Error('Should not cache when required GPG verification cannot be performed'); },
    cleanVersion: (v: string) => v,
    prependPath: (_p: string) => { }
});

const a: ma.TaskLibAnswers = {};
tr.setAnswers(a);
tr.run();
