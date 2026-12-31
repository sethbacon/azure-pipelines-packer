import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import tasks = require('azure-pipelines-task-lib/task');
// One exports object: the two token requests are patched on it.
import ado = require('@4cloudguru/pipeline-task-ado');
import { BasePackerCommandHandler } from '../src/base-packer-command-handler';
import { PackerCommandHandlerAWS } from '../src/aws-packer-command-handler';
import { PackerCommandHandlerGCP } from '../src/gcp-packer-command-handler';
import { PackerCommandHandlerNone } from '../src/none-packer-command-handler';
import { PackerCommandHandlerOCI } from '../src/oci-packer-command-handler';
import { PackerAuthorizationCommandInitializer } from '../src/packer-commands';

/**
 * A long build outlasts the session that its first token was exchanged for. The AWS and
 * Google plugins and the HCP SDK then read the token file again, and the Oracle plugin reads
 * it for every request, so the file they read must be the one that is renewed.
 *
 * Checked in the source of packer-plugin-amazon 1.8.4 (stscreds.IdentityTokenFile),
 * packer-plugin-googlecompute 1.2.9 (externalaccount.fileCredentialSource) and
 * packer-plugin-oracle 1.1.2 (fileConfigurationProvider.KeyID).
 */
describe('Sign-in tokens are renewed while Packer runs', () => {
    /* eslint-disable @typescript-eslint/no-explicit-any -- monkeypatches shared modules */
    const t = tasks as any;
    const a = ado as any;
    const real = {
        tasks: { getInput: t.getInput, getEndpointAuthorizationParameter: t.getEndpointAuthorizationParameter, debug: t.debug, warning: t.warning, setSecret: t.setSecret },
        ado: { generateIdToken: a.generateIdToken, exchangeOidcForUpst: a.exchangeOidcForUpst, readUrlInput: a.readUrlInput },
        setInterval: globalThis.setInterval,
    };
    const realEnv = { ...process.env };

    const PROJECT = '0f0e0d0c-0000-4000-8000-000000000001';
    const INPUTS: Record<string, string> = {
        awsRoleArn: 'arn:aws:iam::123456789012:role/packer', awsRegion: 'us-east-1',
        gcpProjectNumber: '123456789012', gcpWorkloadIdentityPoolId: 'my-pool', gcpWorkloadIdentityProviderId: 'my-provider',
        gcpServiceAccountEmail: 'packer@my-project.iam.gserviceaccount.com',
        ociWifIdentityDomainUrl: 'https://idcs-0123456789abcdef0123456789abcdef.identity.oraclecloud.com', ociWifClientId: 'client',
        ociWifTenancyOcid: 'ocid1.tenancy.oc1..aaaaaaaaexampletenancyocid', ociWifRegion: 'us-ashburn-1',
        environmentServiceNameHCP: 'hcp', hcpProjectId: PROJECT,
        hcpWorkloadProviderResourceName: `iam/project/${PROJECT}/service-principal/ado/workload-identity-provider/azure-devops`,
    };

    let dir: string;
    let ticks: (() => void)[];
    let requests: number;
    /** Replaces the answer to the next request. */
    let next: (() => Promise<string>) | undefined;
    let warnings: string[];
    let handler: BasePackerCommandHandler;

    beforeEach(() => {
        dir = fs.mkdtempSync(path.join(os.tmpdir(), 'token-renewal-'));
        process.env.AGENT_TEMPDIRECTORY = process.env.HOME = process.env.USERPROFILE = dir;
        ticks = [];
        requests = 0;
        next = undefined;
        warnings = [];
        t.getInput = (name: string) => /^environmentAuthScheme/.test(name) ? 'WorkloadIdentityFederation' : INPUTS[name];
        t.getEndpointAuthorizationParameter = () => undefined;
        t.debug = t.setSecret = () => undefined;
        t.warning = (text: string) => { warnings.push(text); };
        a.readUrlInput = (name: string) => INPUTS[name];
        a.generateIdToken = () => {
            requests++;
            const answer = next ?? (() => Promise.resolve(`token-${requests}`));
            next = undefined;
            return answer();
        };
        a.exchangeOidcForUpst = (token: string) => Promise.resolve(token);
        (globalThis as any).setInterval = (tick: () => void) => {
            ticks.push(tick);
            return real.setInterval(() => undefined, 1_000_000).unref();
        };
    });

    afterEach(() => {
        handler.cleanupTempFiles();
        globalThis.setInterval = real.setInterval;
        Object.assign(t, real.tasks);
        Object.assign(a, real.ado);
        ado.EnvironmentVariableHelper.clearTrackedVariables();
        for (const name of Object.keys(process.env)) if (!(name in realEnv)) delete process.env[name];
        Object.assign(process.env, realEnv);
        fs.rmSync(dir, { recursive: true, force: true });
    });

    const settle = () => new Promise(resolve => setImmediate(resolve));
    const renew = async () => { ticks.forEach(tick => tick()); await settle(); };
    const json = (variable: string) => JSON.parse(fs.readFileSync(process.env[variable]!, 'utf8'));
    const provider = () => handler.handleProvider(new PackerAuthorizationCommandInitializer('build', '', 'connection'));

    /** For each identity: how it signs in, and where the plugin finds the token file. */
    const IDENTITIES: [string, () => BasePackerCommandHandler, () => Promise<void>, () => string][] = [
        ['AWS', () => new PackerCommandHandlerAWS(), provider, () => process.env.AWS_WEB_IDENTITY_TOKEN_FILE!],
        ['Google Cloud', () => new PackerCommandHandlerGCP(), provider, () => json('GOOGLE_APPLICATION_CREDENTIALS').credential_source.file],
        ['OCI', () => new PackerCommandHandlerOCI(), provider, () => /^security_token_file=(.*)$/m.exec(fs.readFileSync(process.env.PKR_VAR_oci_access_cfg_file!, 'utf8'))![1]],
        ['HCP', () => new PackerCommandHandlerNone(), () => (handler as any).hcpRegistry.apply(), () => json('HCP_CRED_FILE').workload.file.path],
    ];
    /* eslint-enable @typescript-eslint/no-explicit-any */

    for (const [name, create, signIn, tokenFile] of IDENTITIES) {
        describe(name, () => {
            let file: string;
            const read = () => fs.readFileSync(file, 'utf8');
            beforeEach(async () => {
                handler = create();
                await signIn();
                file = tokenFile();
                assert.strictEqual(read(), 'token-1');
                warnings = [];
            });

            it('the plugin finds a new token in the same file', async () => {
                await renew();
                assert.strictEqual(read(), 'token-2');
                await renew();
                assert.strictEqual(read(), 'token-3');
                assert.deepStrictEqual(warnings, []);
            });

            it('a failed renewal keeps the token, warns, and does not stop the next one', async () => {
                next = () => Promise.reject(new Error('no answer'));
                await renew();
                assert.strictEqual(read(), 'token-1');
                assert.strictEqual(warnings.length, 1);
                assert.match(warnings[0], /Could not renew the sign-in token.*no answer/);
                await renew();
                assert.strictEqual(read(), 'token-3');
            });

            it('the cleanup ends it, also during a request, and leaves no file behind', async () => {
                let answer!: (token: string) => void;
                next = () => new Promise(resolve => { answer = resolve; });
                await renew();
                handler.cleanupTempFiles();
                answer('late');
                await settle();
                await renew();
                assert.strictEqual(requests, 2, 'no request after the cleanup');
                assert.deepStrictEqual(fs.readdirSync(dir), []);
                assert.deepStrictEqual(warnings, []);
            });
        });
    }
});
