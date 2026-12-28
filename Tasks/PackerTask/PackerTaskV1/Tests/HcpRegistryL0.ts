import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as ttm from 'azure-pipelines-task-lib/mock-test';
import tasks = require('azure-pipelines-task-lib/task');
import ado = require('@4cloudguru/pipeline-task-ado');
import { PackerCommandHandlerNone } from '../src/none-packer-command-handler';
import type { Scenario } from './CommandScenario';

/** #584: the HCP Packer registry credentials, which are independent of the provider. */

const PROJECT = '0f0e0d0c-0000-4000-8000-000000000001';
const OTHER_PROJECT = '0f0e0d0c-0000-4000-8000-000000000002';
const ID = 'hcp-client-id';
const SECRET = 'hcp-client-secret-value';

const CREDENTIALS = ['HCP_CLIENT_ID', 'HCP_CLIENT_SECRET', 'HCP_PROJECT_ID'];
const COMPETING = ['HCP_AUTH_URL', 'HCP_AUTH_TLS', 'HCP_API_ADDRESS', 'HCP_API_HOST', 'HCP_API_TLS', 'HCP_CRED_FILE'];

const connection = (fields: Partial<Record<'USERNAME' | 'PASSWORD' | 'PROJECTID', string>> = {}): Record<string, string> =>
    Object.fromEntries(Object.entries({ USERNAME: ID, PASSWORD: SECRET, PROJECTID: PROJECT, ...fields })
        .filter(([, value]) => value)
        .map(([key, value]) => [`ENDPOINT_AUTH_PARAMETER_hcp_${key}`, value]));

async function run(scenario: Scenario): Promise<ttm.MockTestRunner> {
    process.env.SCENARIO = JSON.stringify({ show: [...CREDENTIALS, ...COMPETING], ...scenario });
    const tr = new ttm.MockTestRunner(path.join(__dirname, 'CommandScenario.js'));
    try {
        await tr.runAsync();
    } finally {
        delete process.env.SCENARIO;
    }
    return tr;
}

function assertSeen(tr: ttm.MockTestRunner, when: 'AT_EXEC' | 'AT_EXIT', expected: Record<string, string | undefined>): void {
    for (const [name, value] of Object.entries(expected)) {
        assert.ok(tr.stdout.includes(`${when}:${name}=${value}\n`), `${when} ${name} should be ${value}\n${tr.stdout}`);
    }
}

const HCP = { environmentServiceNameHCP: 'hcp' };
const NOTHING = Object.fromEntries(CREDENTIALS.map(name => [name, undefined]));
const ALL = { HCP_CLIENT_ID: ID, HCP_CLIENT_SECRET: SECRET, HCP_PROJECT_ID: PROJECT };

describe('HCP Packer registry credentials (#584)', function () {
    this.timeout(30000);

    const COMMANDS: Record<string, { exec: string; inputs?: Record<string, string> }> = {
        build: { exec: 'packer build .' },
        validate: { exec: 'packer validate .' },
        inspect: { exec: 'packer inspect .' },
        console: { exec: 'packer console .' },
        custom: { exec: 'packer build x.pkr.hcl', inputs: { customCommand: 'build', commandOptions: 'x.pkr.hcl' } },
    };
    for (const [command, { exec, inputs }] of Object.entries(COMMANDS)) {
        it(`${command} gives them to Packer and removes them afterwards`, async () => {
            const tr = await run({ inputs: { command, ...inputs, ...HCP }, exec, env: connection() });
            assert.ok(tr.succeeded, tr.stdout);
            assertSeen(tr, 'AT_EXEC', ALL);
            assertSeen(tr, 'AT_EXIT', NOTHING);
            assert.ok(tr.stdout.includes(`##vso[task.setsecret]${SECRET}`), 'the secret must be masked');
        });
    }

    it('a command that does not use the registry does not get them', async () => {
        const tr = await run({ inputs: { command: 'init', ...HCP }, exec: 'packer init .', env: connection() });
        assert.ok(tr.succeeded, tr.stdout);
        assertSeen(tr, 'AT_EXEC', NOTHING);
    });

    it('without a connection, variables mapped on the step are left alone', async () => {
        const env = { ...ALL, HCP_CRED_FILE: '/agent/cred.json' };
        const tr = await run({ inputs: { command: 'build' }, exec: 'packer build .', env });
        assert.ok(tr.succeeded, tr.stdout);
        assertSeen(tr, 'AT_EXEC', env);
    });

    it('hcpProjectId replaces the project of the connection', async () => {
        const tr = await run({ inputs: { command: 'build', ...HCP, hcpProjectId: OTHER_PROJECT }, exec: 'packer build .', env: connection() });
        assert.ok(tr.succeeded, tr.stdout);
        assertSeen(tr, 'AT_EXEC', { HCP_PROJECT_ID: OTHER_PROJECT });
    });

    it('settings that would send the secret elsewhere are cleared', async () => {
        const env = { ...connection(), ...Object.fromEntries(COMPETING.map(name => [name, 'inherited'])) };
        const tr = await run({ inputs: { command: 'build', ...HCP }, exec: 'packer build .', env });
        assert.ok(tr.succeeded, tr.stdout);
        assertSeen(tr, 'AT_EXEC', Object.fromEntries(COMPETING.map(name => [name, undefined])));
        for (const name of COMPETING) assert.ok(tr.warningIssues.some(w => w.includes(`'${name}'`)), `no warning for ${name}`);
    });

    const REFUSED: { what: string; env?: Record<string, string>; inputs?: Record<string, string>; error: string }[] = [
        { what: 'no client ID', env: connection({ USERNAME: '' }), error: "field 'username' is missing" },
        { what: 'no client secret', env: connection({ PASSWORD: '' }), error: "field 'password' is missing" },
        { what: 'no project', env: connection({ PROJECTID: '' }), error: "field 'projectId' is missing" },
        { what: 'a project name instead of its ID', env: connection({ PROJECTID: 'my-project' }), error: 'is not a valid HCP project ID' },
        { what: 'an hcpProjectId that is not an ID', inputs: { hcpProjectId: 'my-project' }, error: "Input 'hcpProjectId' is not a valid HCP project ID" },
    ];
    for (const { what, env, inputs, error } of REFUSED) {
        it(`refuses ${what} before Packer runs`, async () => {
            const tr = await run({ inputs: { command: 'build', ...HCP, ...inputs }, exec: 'packer build .', env: env ?? connection() });
            assert.ok(tr.failed, tr.stdout);
            assert.ok(tr.errorIssues.join('\n').includes(error), tr.errorIssues.join('\n'));
            assert.ok(!tr.stdout.includes('AT_EXEC'), 'Packer must not run');
        });
    }

    describe('with Workload Identity Federation', () => {
        const PROVIDER = `iam/project/${PROJECT}/service-principal/ado/workload-identity-provider/azure-devops`;
        const WIF = { ...HCP, environmentAuthSchemeHCP: 'WorkloadIdentityFederation', hcpWorkloadProviderResourceName: PROVIDER };
        const NO_KEY = connection({ USERNAME: '', PASSWORD: '' });
        let temp: string;
        beforeEach(() => { temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hcp-wif-')); });
        afterEach(() => fs.rmSync(temp, { recursive: true, force: true }));

        it('Packer gets a credential file instead of a key, and it is deleted afterwards', async () => {
            const inherited = { HCP_CLIENT_ID: 'inherited', HCP_CLIENT_SECRET: 'inherited', HCP_AUTH_URL: 'https://elsewhere.example' };
            const env = { ...NO_KEY, ...inherited, AGENT_TEMPDIRECTORY: temp };
            const tr = await run({ inputs: { command: 'build', ...WIF }, exec: 'packer build .', idToken: 'ado-id-token', env });
            assert.ok(tr.succeeded, tr.stdout);
            assertSeen(tr, 'AT_EXEC', { HCP_CLIENT_ID: undefined, HCP_CLIENT_SECRET: undefined, HCP_AUTH_URL: undefined, HCP_PROJECT_ID: PROJECT });
            assert.ok(tr.stdout.includes(`AT_EXEC:HCP_CRED_FILE=${path.join(temp, 'hcp-credentials-')}`), tr.stdout);
            assertSeen(tr, 'AT_EXIT', { HCP_CRED_FILE: undefined, HCP_PROJECT_ID: undefined });
            assert.deepStrictEqual(fs.readdirSync(temp).filter(name => name.startsWith('hcp-')), []);
            assert.ok(tr.stdout.includes('##vso[task.setsecret]ado-id-token'), 'the token must be masked');
        });

        const REFUSED_WIF: { what: string; inputs: Record<string, string>; error: string }[] = [
            { what: 'no provider', inputs: { hcpWorkloadProviderResourceName: '' }, error: "Input 'hcpWorkloadProviderResourceName' is missing" },
            { what: 'a provider name that is not a resource name', inputs: { hcpWorkloadProviderResourceName: 'azure-devops' }, error: 'is not a valid resource name' },
            { what: 'a provider that leaves its path', inputs: { hcpWorkloadProviderResourceName: `${PROVIDER}/../x` }, error: 'is not a valid resource name' },
            { what: 'an unknown scheme', inputs: { environmentAuthSchemeHCP: 'Token' }, error: "Unrecognized authorization scheme 'Token' for input 'environmentAuthSchemeHCP'" },
        ];
        for (const { what, inputs, error } of REFUSED_WIF) {
            it(`refuses ${what} before a token is requested`, async () => {
                const tr = await run({ inputs: { command: 'build', ...WIF, ...inputs }, exec: 'packer build .', idToken: 'ado-id-token', env: NO_KEY });
                assert.ok(tr.failed, tr.stdout);
                assert.ok(tr.errorIssues.join('\n').includes(error), tr.errorIssues.join('\n'));
                assert.ok(!tr.stdout.includes('ado-id-token'), 'no token may be requested');
            });
        }
    });

    for (const command of ['build', 'validate', 'console', 'custom'] as const) {
        it(`are set before the provider, which may run \`packer inspect\` on the template (${command})`, async () => {
            const getInput = tasks.getInput, readUrlInput = ado.readUrlInput;
            const inputs: Record<string, string> = { customCommand: 'build' };
            Object.assign(tasks, { getInput: (name: string) => inputs[name] });
            Object.assign(ado, { readUrlInput: (name: string) => inputs[name] });
            const order: string[] = [];
            const tool = { arg: () => tool, line: () => tool, on: () => tool, execAsync: async () => { order.push('packer'); return 0; } };
            const handler = Object.assign(new PackerCommandHandlerNone(), {
                packerToolHandler: { createToolRunner: () => tool },
                hcpRegistry: { apply: async () => { order.push('hcp'); }, cleanup: () => undefined },
                handleProvider: async () => { order.push('provider'); },
            }) as unknown as PackerCommandHandlerNone;
            try {
                await handler[command]();
            } finally {
                Object.assign(tasks, { getInput });
                Object.assign(ado, { readUrlInput });
            }
            assert.deepStrictEqual(order, ['hcp', 'provider', 'packer']);
        });
    }

    it('the connection type and its fields are declared in the extension manifest', () => {
        const read = (...parts: string[]) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', ...parts), 'utf8'));
        const input = read('task.json').inputs.find((i: { name: string }) => i.name === 'environmentServiceNameHCP');
        const type = input.type.replace('connectedService:', '');
        const contribution = read('..', '..', '..', 'azure-devops-extension.json').contributions
            .find((c: { properties: { name: string } }) => c.properties.name === type);
        assert.ok(contribution, `no contribution named ${type}`);
        const fields = contribution.properties.authenticationSchemes[0].inputDescriptors as { id: string; isConfidential: boolean; validation: { isRequired: boolean } }[];
        assert.deepStrictEqual(fields.map(f => [f.id, f.isConfidential]), [['username', false], ['password', true], ['projectId', false]]);
        // Workload identity federation has no client ID and secret to enter.
        assert.deepStrictEqual(fields.filter(f => f.validation.isRequired).map(f => f.id), ['projectId']);
    });
});
