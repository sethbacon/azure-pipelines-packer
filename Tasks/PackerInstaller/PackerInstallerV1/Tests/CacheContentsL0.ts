import * as assert from 'assert';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import tasks = require('azure-pipelines-task-lib/task');
import tools = require('azure-pipelines-tool-lib/tool');
import httpClient = require('../src/http-client');
import gpgVerifier = require('../src/gpg-verifier');
import ado = require('@4cloudguru/pipeline-task-ado');
import { downloadPacker, getCacheHashSidecarPath, getCacheTrustSidecarPath, readCacheTrust } from '../src/packer-installer';

/**
 * What an install leaves in the agent's tool cache, on real files (#623, #624). The network,
 * the signature check and the unzip step are stubbed; the tool library's own cacheDir() and
 * findLocalTool() run.
 */
describe('contents of the cached Packer folder (#623, #624)', () => {
    /* eslint-disable @typescript-eslint/no-explicit-any -- monkeypatch the shared modules */
    const t = tasks as any, l = tools as any, h = httpClient as any, g = gpgVerifier as any, a = ado as any;
    /* eslint-enable @typescript-eslint/no-explicit-any */
    const original = {
        getInput: t.getInput, warning: t.warning, loc: t.loc, setVariable: t.setVariable, extractZip: l.extractZip,
        fetchJson: h.fetchJson, fetchText: h.fetchText, downloadToFile: h.downloadToFile, verify: g.verifyGpgSignature,
        readUrlInput: a.readUrlInput,
        toolsDirectory: process.env.AGENT_TOOLSDIRECTORY, tempDirectory: process.env.AGENT_TEMPDIRECTORY,
    };
    const EXE = process.platform === 'win32' ? 'packer.exe' : 'packer';
    const sha256 = (data: string) => crypto.createHash('sha256').update(data).digest('hex');
    const PACKER = 'the packer binary';
    const ZIP = 'the archive';
    /** Records as an installer up to 1.7.1 kept them, claiming the best trust there is. */
    const FORGED = {
        [`${EXE}.sha256`]: sha256(PACKER),
        [`${EXE}.trust.json`]: JSON.stringify({ sha256: sha256(PACKER), signed: true, sources: ['hashicorp'] }),
    };
    const REGISTRY = {
        downloadSource: 'registry', registryUrl: 'https://registry.example.com', registryMirrorName: 'packer',
        registryAllowedHosts: 'registry.example.com,storage.example.com',
    };

    let root: string, folder: string, warnings: string[], downloads: number;
    let inputs: Record<string, string>;
    let archive: Record<string, string>;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'packer-cache-contents-'));
        folder = path.join(root, 'tools', 'packer', '1.12.0', os.arch());
        fs.mkdirSync(path.join(root, 'temp'));
        process.env.AGENT_TOOLSDIRECTORY = path.join(root, 'tools');
        process.env.AGENT_TEMPDIRECTORY = path.join(root, 'temp');
        warnings = [];
        downloads = 0;
        inputs = {};
        archive = { [EXE]: PACKER, 'LICENSE.txt': 'licence' };
        t.getInput = (name: string) => inputs[name];
        a.readUrlInput = (name: string) => inputs[name];
        t.warning = (message: string) => { warnings.push(message); };
        t.loc = (key: string, ...args: unknown[]) => [key, ...args].join(' ');
        t.setVariable = () => { };
        l.extractZip = async () => {
            const extracted = fs.mkdtempSync(path.join(root, 'temp', 'extracted-'));
            write(extracted, archive);
            return extracted;
        };
        h.fetchJson = async () => ({ download_url: 'https://storage.example.com/packer.zip', sha256: sha256(ZIP) });
        h.fetchText = async () => ['linux', 'darwin', 'windows'].flatMap(system => ['amd64', 'arm64', '386', 'arm']
            .map(arch => `${sha256(ZIP)}  packer_1.12.0_${system}_${arch}.zip\n`)).join('');
        h.downloadToFile = async (_url: string, to: string) => { downloads++; fs.writeFileSync(to, ZIP); };
        g.verifyGpgSignature = async () => true;
    });
    afterEach(() => {
        Object.assign(t, { getInput: original.getInput, warning: original.warning, loc: original.loc, setVariable: original.setVariable });
        l.extractZip = original.extractZip;
        Object.assign(h, { fetchJson: original.fetchJson, fetchText: original.fetchText, downloadToFile: original.downloadToFile });
        g.verifyGpgSignature = original.verify;
        a.readUrlInput = original.readUrlInput;
        for (const [name, value] of [['AGENT_TOOLSDIRECTORY', original.toolsDirectory], ['AGENT_TEMPDIRECTORY', original.tempDirectory]] as const) {
            if (value === undefined) delete process.env[name]; else process.env[name] = value;
        }
        fs.rmSync(root, { recursive: true, force: true });
    });

    function write(directory: string, files: Record<string, string>): void {
        fs.mkdirSync(directory, { recursive: true });
        for (const [name, content] of Object.entries(files)) {
            fs.mkdirSync(path.dirname(path.join(directory, name)), { recursive: true });
            fs.writeFileSync(path.join(directory, name), content);
        }
    }

    /** An entry as an earlier installer version would have left it: the whole archive. */
    function cachedByOldVersion(files: Record<string, string>): void {
        write(folder, files);
        fs.writeFileSync(`${folder}.complete`, '');
    }

    const cached = () => fs.readdirSync(folder).sort();

    it('caches only the executable and the licence', async () => {
        // On Windows a mirror may write the name in another case, and Packer is still found.
        const shipped = process.platform === 'win32' ? 'Packer.exe' : EXE;
        archive = { [shipped]: PACKER, 'LICENSE.txt': 'licence', git: 'a planted program', 'plugins/packer-plugin-x': 'a planted plugin' };
        const packerPath = await downloadPacker('1.12.0');
        assert.strictEqual(packerPath, path.join(folder, shipped));
        assert.deepStrictEqual(cached(), ['LICENSE.txt', shipped]);
        assert.deepStrictEqual(readCacheTrust(packerPath), { sha256: sha256(PACKER), signed: true, sources: ['hashicorp'] });
        await downloadPacker('1.12.0');
        assert.strictEqual(downloads, 1, 'the record must be found again on the next use');
    });

    it('does not take a trust record from the archive: checksum only', async () => {
        inputs = REGISTRY;
        Object.assign(archive, FORGED);
        const packerPath = await downloadPacker('1.12.0');
        assert.deepStrictEqual(cached(), ['LICENSE.txt', EXE]);
        assert.strictEqual(readCacheTrust(packerPath)?.signed, false);
    });

    it('does not take a trust record from the archive: nothing verified', async () => {
        inputs = { ...REGISTRY, requireChecksum: 'false' };
        h.fetchJson = async () => ({ download_url: 'https://storage.example.com/packer.zip' });
        Object.assign(archive, FORGED);
        const packerPath = await downloadPacker('1.12.0');
        assert.deepStrictEqual(cached(), ['LICENSE.txt', EXE]);
        assert.ok(!fs.existsSync(getCacheHashSidecarPath(packerPath)));
        assert.strictEqual(readCacheTrust(packerPath), undefined);
    });

    it('verifies an entry of an earlier version again, and deletes what does not belong to Packer', async () => {
        cachedByOldVersion({ ...archive, ...FORGED, git: 'a planted program' });
        const packerPath = await downloadPacker('1.12.0');
        assert.strictEqual(downloads, 1, 'records inside the folder must not be trusted');
        assert.deepStrictEqual(cached(), ['LICENSE.txt', EXE]);
        assert.deepStrictEqual(warnings.filter(w => w.startsWith('CachedToolOtherFilesRemoved')), ['CachedToolOtherFilesRemoved packer 1.12.0 "git"']);
        assert.strictEqual(readCacheTrust(packerPath)?.signed, true);
        await downloadPacker('1.12.0');
        assert.strictEqual(downloads, 1, 'only the first use after the update downloads it');
    });

    it('says nothing when only its own old records are deleted', async () => {
        cachedByOldVersion({ ...archive, ...FORGED, [`${EXE}.sha256.0b6f.tmp`]: '' });
        await downloadPacker('1.12.0');
        assert.deepStrictEqual(cached(), ['LICENSE.txt', EXE]);
        assert.deepStrictEqual(warnings, []);
    });

    it('leaves the folder alone when the cached executable is not the released one', async () => {
        cachedByOldVersion({ ...archive, [EXE]: 'something else', git: 'evidence' });
        await assert.rejects(downloadPacker('1.12.0'), /CachedToolReverificationMismatch/);
        assert.deepStrictEqual(cached(), ['LICENSE.txt', 'git', EXE].sort());
    });

    it('drops the records of a folder that was deleted', async () => {
        const packerPath = await downloadPacker('1.12.0');
        fs.rmSync(folder, { recursive: true });
        inputs = { ...REGISTRY, requireChecksum: 'false' };
        h.fetchJson = async () => ({ download_url: 'https://storage.example.com/packer.zip' });
        archive[EXE] = 'another build';
        await downloadPacker('1.12.0');
        assert.ok(!fs.existsSync(getCacheHashSidecarPath(packerPath)) && !fs.existsSync(getCacheTrustSidecarPath(packerPath)));
    });
});
