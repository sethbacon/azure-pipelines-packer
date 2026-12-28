import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import tasks = require('azure-pipelines-task-lib/task');
import ado = require('@4cloudguru/pipeline-task-ado');
import { HcpRegistryCredentials } from '../src/hcp-registry-credentials';

/** #584: what happens to the HCP tokens while Packer runs and after it, on a real file system. */

const PROJECT = '0f0e0d0c-0000-4000-8000-000000000001';
const PROVIDER = `iam/project/${PROJECT}/service-principal/ado/workload-identity-provider/azure-devops`;
const ENDPOINT: Record<string, string> = { username: 'my-client', password: 'my-secret', projectId: PROJECT };

describe('HCP token lifecycle (#584)', () => {
    const real = {
        getInput: tasks.getInput, getEndpointAuthorizationParameter: tasks.getEndpointAuthorizationParameter,
        warning: tasks.warning, generateIdToken: ado.generateIdToken, setInterval: globalThis.setInterval,
    };
    const realHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

    let home: string;
    let cacheFile: string;
    let inputs: Record<string, string>;
    let warnings: string[];
    let tokens: (() => Promise<string>)[];
    let renew: (() => void) | undefined;
    let written: string[];
    let credentials: HcpRegistryCredentials;

    beforeEach(() => {
        home = fs.mkdtempSync(path.join(os.tmpdir(), 'hcp-home-'));
        process.env.HOME = process.env.USERPROFILE = home;
        cacheFile = path.join(home, '.config', 'hcp', 'creds-cache.json');
        inputs = { environmentServiceNameHCP: 'hcp' };
        warnings = [];
        tokens = [];
        renew = undefined;
        written = [];
        /* eslint-disable @typescript-eslint/no-explicit-any */
        (tasks as any).getInput = (name: string) => inputs[name];
        (tasks as any).getEndpointAuthorizationParameter = (_: string, key: string) => ENDPOINT[key];
        (tasks as any).warning = (text: string) => { warnings.push(text); };
        (ado as any).generateIdToken = () => tokens.shift()!();
        (globalThis as any).setInterval = (callback: () => void) => {
            renew = callback;
            return real.setInterval(() => undefined, 1_000_000).unref();
        };
        /* eslint-enable @typescript-eslint/no-explicit-any */
        credentials = new HcpRegistryCredentials((prefix, ext, content) => {
            const file = path.join(home, `${prefix}-${written.length}.${ext}`);
            fs.writeFileSync(file, content);
            written.push(file);
            return file;
        });
    });

    afterEach(() => {
        credentials.cleanup();
        ado.EnvironmentVariableHelper.clearTrackedVariables();
        Object.assign(tasks, { getInput: real.getInput, getEndpointAuthorizationParameter: real.getEndpointAuthorizationParameter, warning: real.warning });
        Object.assign(ado, { generateIdToken: real.generateIdToken });
        globalThis.setInterval = real.setInterval;
        for (const [name, value] of Object.entries(realHome)) {
            if (value === undefined) delete process.env[name]; else process.env[name] = value;
        }
        fs.rmSync(home, { recursive: true, force: true });
    });

    const useWorkloadIdentity = () => Object.assign(inputs, { environmentAuthSchemeHCP: 'WorkloadIdentityFederation', hcpWorkloadProviderResourceName: PROVIDER });
    const issue = (...values: string[]) => { tokens = values.map(value => () => Promise.resolve(value)); };
    /** The token Packer would read now: it follows the credential file, as the HCP SDK does. */
    const tokenPackerReads = () => {
        const file = JSON.parse(fs.readFileSync(process.env.HCP_CRED_FILE!, 'utf8'));
        assert.deepStrictEqual(Object.keys(file.workload).sort(), ['file', 'provider_resource_name']);
        assert.strictEqual(file.scheme, 'workload');
        assert.strictEqual(file.workload.provider_resource_name, PROVIDER);
        return fs.readFileSync(file.workload.file.path, 'utf8');
    };
    const settle = () => new Promise(resolve => setImmediate(resolve));

    it('the credential file names the provider and the file with the token', async () => {
        useWorkloadIdentity();
        issue('first');
        await credentials.apply();
        assert.strictEqual(tokenPackerReads(), 'first');
    });

    it('the token is renewed while Packer runs', async () => {
        useWorkloadIdentity();
        issue('first', 'second');
        await credentials.apply();
        renew!();
        await settle();
        assert.strictEqual(tokenPackerReads(), 'second');
        assert.deepStrictEqual(warnings, []);
    });

    it('a failed renewal keeps the old token, warns, and does not stop the next one', async () => {
        useWorkloadIdentity();
        tokens = [() => Promise.resolve('first'), () => Promise.reject(new Error('no answer')), () => Promise.resolve('third')];
        await credentials.apply();
        renew!();
        await settle();
        assert.strictEqual(tokenPackerReads(), 'first');
        assert.ok(warnings[0].includes('Could not renew the Azure DevOps token for HCP') && warnings[0].includes('no answer'), warnings[0]);
        renew!();
        await settle();
        assert.strictEqual(tokenPackerReads(), 'third');
    });

    it('a renewal that finishes after the command writes nothing', async () => {
        useWorkloadIdentity();
        let answer!: (token: string) => void;
        tokens = [() => Promise.resolve('first'), () => new Promise(resolve => { answer = resolve; })];
        await credentials.apply();
        renew!();
        credentials.cleanup();
        const before = written.length;
        answer('late');
        await settle();
        assert.strictEqual(written.length, before);
    });

    it('the client secret needs no renewal', async () => {
        await credentials.apply();
        assert.strictEqual(renew, undefined);
    });

    describe('the access token that the HCP SDK saves in the home folder', () => {
        const OTHERS = { login: { access_token: 'l' }, 'service-principals': { other: { access_token: 'o' } }, workloads: { other: { access_token: 'w' } } };
        const save = () => {
            const cache = structuredClone(OTHERS) as Record<string, Record<string, unknown>>;
            cache['service-principals']['my-client'] = { access_token: 'mine' };
            cache.workloads[PROVIDER] = { access_token: 'mine' };
            fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
            fs.writeFileSync(cacheFile, JSON.stringify(cache), { mode: 0o700 });
        };
        const read = () => JSON.parse(fs.readFileSync(cacheFile, 'utf8'));

        for (const [scheme, section, key] of [['ServiceConnection', 'service-principals', 'my-client'], ['WorkloadIdentityFederation', 'workloads', PROVIDER]]) {
            it(`is removed before and after the command, and others stay (${scheme})`, async () => {
                if (scheme !== 'ServiceConnection') useWorkloadIdentity();
                issue('first');
                for (const step of [() => credentials.apply(), () => credentials.cleanup()]) {
                    save();
                    await step();
                    assert.strictEqual(read()[section][key], undefined);
                    const { login, 'service-principals': { other }, workloads: { other: otherWorkload } } = read();
                    assert.deepStrictEqual([login, other, otherWorkload], [OTHERS.login, OTHERS['service-principals'].other, OTHERS.workloads.other]);
                }
                if (process.platform !== 'win32') assert.strictEqual(fs.statSync(cacheFile).mode & 0o077, 0);
                assert.deepStrictEqual(warnings, []);
            });
        }

        it('is removed after the command although HOME changed in the meantime', async () => {
            await credentials.apply();
            save();
            process.env.HOME = process.env.USERPROFILE = path.join(home, 'elsewhere');
            credentials.cleanup();
            assert.strictEqual(read()['service-principals']['my-client'], undefined);
        });

        it('no file, no warning', async () => {
            await credentials.apply();
            credentials.cleanup();
            assert.deepStrictEqual(warnings, []);
            assert.ok(!fs.existsSync(cacheFile));
        });

        const UNUSABLE: Record<string, () => void> = {
            'is not JSON': () => fs.writeFileSync(cacheFile, 'tok3n'),
            'is far too large': () => fs.writeFileSync(cacheFile, JSON.stringify({ 'service-principals': { 'my-client': 'x'.repeat(2 ** 20) } })),
        };
        for (const [what, create] of Object.entries(UNUSABLE)) {
            it(`a file that ${what} is reported and left alone`, async () => {
                await credentials.apply();
                fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
                create();
                const before = fs.readFileSync(cacheFile, 'utf8');
                credentials.cleanup();
                assert.ok(warnings[0].includes('Could not remove the HCP access token'), warnings[0]);
                assert.ok(!warnings[0].includes('tok3n'), 'part of the file in the log');
                assert.strictEqual(fs.readFileSync(cacheFile, 'utf8'), before);
            });
        }

        it('a symbolic link is reported, and the file it names is not written', async function () {
            // Creating one needs a special right on Windows.
            if (process.platform === 'win32') return;
            await credentials.apply();
            save();
            const target = path.join(home, 'elsewhere.json');
            fs.renameSync(cacheFile, target);
            fs.symlinkSync(target, cacheFile);
            const before = fs.readFileSync(target, 'utf8');
            credentials.cleanup();
            assert.ok(warnings[0].includes('symbolic link'), warnings[0]);
            assert.strictEqual(fs.readFileSync(target, 'utf8'), before);
        });

        it('is left alone when the step names no HCP connection', async () => {
            inputs = {};
            save();
            await credentials.apply();
            credentials.cleanup();
            assert.strictEqual(read()['service-principals']['my-client'].access_token, 'mine');
        });
    });
});
