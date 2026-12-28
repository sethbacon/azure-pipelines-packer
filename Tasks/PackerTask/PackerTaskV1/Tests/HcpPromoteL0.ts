import * as assert from 'assert';
import * as path from 'path';
import * as ttm from 'azure-pipelines-task-lib/mock-test';
import tasks = require('azure-pipelines-task-lib/task');
import ado = require('@4cloudguru/pipeline-task-ado');
import core = require('@4cloudguru/pipeline-task-core');
import { assignVersionToChannel } from '../src/hcp-channel';

/** #584: hcp_promote points an HCP Packer channel at a version, without Packer. */

const PROJECT = '0f0e0d0c-0000-4000-8000-000000000001';
const ORGANIZATION = '0f0e0d0c-0000-4000-8000-0000000000aa';
const PROVIDER = `iam/project/${PROJECT}/service-principal/ado/workload-identity-provider/azure-devops`;
const ENDPOINT: Record<string, string> = { username: 'my+client', password: 'my/secret', projectId: PROJECT };

type Request = Parameters<typeof core.httpsRequest>[0];
type Answer = { status: number; body: unknown } | Error;

describe('hcp_promote (#584)', function () {
    this.timeout(30000);

    const real = {
        tasks: { getInput: tasks.getInput, getEndpointAuthorizationParameter: tasks.getEndpointAuthorizationParameter, setSecret: tasks.setSecret, getHttpProxyConfiguration: tasks.getHttpProxyConfiguration },
        ado: { generateIdToken: ado.generateIdToken },
        core: { httpsRequest: core.httpsRequest },
        log: console.log,
    };

    let inputs: Record<string, string>;
    let sent: Request[];
    let secrets: string[];
    let log: string[];
    /** Answers by path. A list is used up one by one. */
    let answers: Record<string, Answer | Answer[]>;

    const CHANNEL = `/packer/2023-01-01/organizations/${ORGANIZATION}/projects/${PROJECT}/buckets/ubuntu/channels/production`;
    const ORGANIZATIONS = '/resource-manager/2019-12-10/organizations';

    beforeEach(() => {
        inputs = { environmentServiceNameHCP: 'hcp', hcpBucketName: 'ubuntu', hcpChannelName: 'production', hcpVersionFingerprint: 'ado-42' };
        sent = [];
        secrets = [];
        log = [];
        answers = {
            '/oauth2/token': { status: 200, body: { access_token: 'key-access-token' } },
            [`/2019-12-10/${PROVIDER}/exchange-token`]: { status: 200, body: { access_token: 'exchanged-access-token' } },
            [ORGANIZATIONS]: { status: 200, body: { organizations: [{ id: ORGANIZATION }] } },
            [CHANNEL]: { status: 200, body: { channel: { version: { name: 'v12' } } } },
        };
        Object.assign(tasks, {
            getInput: (name: string) => inputs[name],
            getEndpointAuthorizationParameter: (_: string, key: string) => ENDPOINT[key],
            setSecret: (value: string) => { secrets.push(value); },
            getHttpProxyConfiguration: () => null,
        });
        Object.assign(ado, { generateIdToken: () => Promise.resolve('ado-id-token') });
        Object.assign(core, {
            httpsRequest: (options: Request) => {
                sent.push(options);
                const planned = answers[options.url.pathname];
                const answer = Array.isArray(planned) ? planned.shift()! : planned;
                if (answer instanceof Error) return Promise.reject(answer);
                return Promise.resolve({ status: answer.status, headers: {}, body: typeof answer.body === 'string' ? answer.body : JSON.stringify(answer.body) });
            },
        });
        console.log = (text: string) => { log.push(text); };
    });

    afterEach(() => {
        console.log = real.log;
        Object.assign(tasks, real.tasks);
        Object.assign(ado, real.ado);
        Object.assign(core, real.core);
    });

    const summary = () => sent.map(({ method, url }) => `${method} ${url.origin}${url.pathname}`);
    const bodyOf = (index: number) => sent[index].body?.toString();

    it('signs in with the key, finds the organization and changes only the version of the channel', async () => {
        await assignVersionToChannel();
        assert.deepStrictEqual(summary(), [
            'POST https://auth.idp.hashicorp.com/oauth2/token',
            `GET https://api.cloud.hashicorp.com${ORGANIZATIONS}`,
            `PATCH https://api.cloud.hashicorp.com${CHANNEL}`,
        ]);
        const key = Buffer.from('my%2Bclient:my%2Fsecret').toString('base64');
        assert.strictEqual(sent[0].headers!.Authorization, `Basic ${key}`);
        assert.strictEqual(bodyOf(0), 'grant_type=client_credentials&audience=https%3A%2F%2Fapi.hashicorp.cloud');
        assert.ok(sent.every(request => request.rejectUnauthorized === true), 'certificates must be verified');
        for (const request of sent.slice(1)) assert.strictEqual(request.headers!.Authorization, 'Bearer key-access-token');
        assert.deepStrictEqual(JSON.parse(bodyOf(2)!), { version_fingerprint: 'ado-42', update_mask: 'versionFingerprint' });
        assert.deepStrictEqual(log, ["Channel 'production' of HCP Packer bucket 'ubuntu' now points to v12 (fingerprint ado-42)."]);
        assert.deepStrictEqual(secrets, ['my/secret', key, 'key-access-token']);
    });

    it('signs in with the token of the pipeline', async () => {
        Object.assign(inputs, { environmentAuthSchemeHCP: 'WorkloadIdentityFederation', hcpWorkloadProviderResourceName: PROVIDER });
        await assignVersionToChannel();
        assert.strictEqual(summary()[0], `POST https://api.cloud.hashicorp.com/2019-12-10/${PROVIDER}/exchange-token`);
        assert.deepStrictEqual(JSON.parse(bodyOf(0)!), { jwt_token: 'ado-id-token' });
        assert.strictEqual(sent[0].headers!.Authorization, undefined);
        assert.strictEqual(sent[2].headers!.Authorization, 'Bearer exchanged-access-token');
        assert.deepStrictEqual(secrets, ['ado-id-token', 'exchanged-access-token']);
    });

    describe('HCP_GEOGRAPHY, which Packer reads too', () => {
        const ambient = process.env.HCP_GEOGRAPHY;
        afterEach(() => { if (ambient === undefined) delete process.env.HCP_GEOGRAPHY; else process.env.HCP_GEOGRAPHY = ambient; });

        it('eu sends every request to the European addresses', async () => {
            process.env.HCP_GEOGRAPHY = 'eu';
            await assignVersionToChannel();
            Object.assign(inputs, { environmentAuthSchemeHCP: 'WorkloadIdentityFederation', hcpWorkloadProviderResourceName: PROVIDER });
            await assignVersionToChannel();
            assert.deepStrictEqual(sent.map(({ url }) => url.origin), [
                'https://auth.idp.eu.hashicorp.com', 'https://api.cloud.eu.hashicorp.com', 'https://api.cloud.eu.hashicorp.com',
                'https://api.cloud.eu.hashicorp.com', 'https://api.cloud.eu.hashicorp.com', 'https://api.cloud.eu.hashicorp.com',
            ]);
        });

        it('us is the default', async () => {
            process.env.HCP_GEOGRAPHY = 'us';
            await assignVersionToChannel();
            assert.strictEqual(sent[0].url.origin, 'https://auth.idp.hashicorp.com');
        });

        it('any other value is refused before anything is sent', async () => {
            process.env.HCP_GEOGRAPHY = 'https://example.net';
            await assert.rejects(assignVersionToChannel(), /HCP_GEOGRAPHY is "https:\/\/example\.net"\. Valid values: us, eu/);
            assert.deepStrictEqual(sent, []);
        });
    });

    const INPUTS: { what: string; inputs: Record<string, string>; error: RegExp }[] = [
        { what: 'no connection', inputs: { environmentServiceNameHCP: '' }, error: /'environmentServiceNameHCP' is required/ },
        { what: 'no bucket', inputs: { hcpBucketName: '' }, error: /^Error: hcpBucketName '' is not a valid/ },
        { what: 'a channel that leaves its path', inputs: { hcpChannelName: '../x' }, error: /^Error: hcpChannelName '\.\.\/x' is not a valid/ },
        { what: 'a build variable that was never set', inputs: { hcpVersionFingerprint: '$(imageBuild.hcpPackerFingerprint)' }, error: /^Error: hcpVersionFingerprint '\$\(imageBuild/ },
    ];
    for (const row of INPUTS) {
        it(`refuses ${row.what} before anything is sent`, async () => {
            Object.assign(inputs, row.inputs);
            await assert.rejects(assignVersionToChannel(), row.error);
            assert.deepStrictEqual(sent, []);
        });
    }

    const REFUSALS: { what: string; at: string; answer: Answer; error: RegExp }[] = [
        { what: 'HCP refuses the sign-in', at: '/oauth2/token', answer: { status: 401, body: { error: 'invalid_client' } }, error: /POST \/oauth2\/token: HTTP 401: .*invalid_client/ },
        { what: 'the sign-in returns no token', at: '/oauth2/token', answer: { status: 200, body: {} }, error: /without an access token/ },
        { what: 'the channel does not exist', at: CHANNEL, answer: { status: 404, body: { code: 5, message: 'channel not found' } }, error: /PATCH .*\/channels\/production: HTTP 404: channel not found$/ },
        { what: 'the answer is not from HCP', at: CHANNEL, answer: { status: 200, body: '<html>proxy</html>' }, error: /HTTP 200: <html>proxy/ },
        { what: 'the principal is in two organizations', at: ORGANIZATIONS, answer: { status: 200, body: { organizations: [{ id: 'a' }, { id: 'b' }] } }, error: /HCP listed 2/ },
        { what: 'the organization ID is not an ID', at: ORGANIZATIONS, answer: { status: 200, body: { organizations: [{ id: '../../x' }] } }, error: /HCP organization ID/ },
    ];
    for (const { what, at, answer, error } of REFUSALS) {
        it(`fails when ${what}`, async () => {
            answers[at] = answer;
            await assert.rejects(assignVersionToChannel(), error);
            assert.deepStrictEqual(log, []);
        });
    }

    it('an error message from HCP cannot start a second log line', async () => {
        answers[CHANNEL] = { status: 400, body: { message: 'no\n##vso[task.setvariable variable=x]y' } };
        await assert.rejects(assignVersionToChannel(), (error: Error) => !/[\r\n]/.test(error.message));
    });

    it('tries again after a failure that may pass, and only then', async () => {
        answers[CHANNEL] = [{ status: 503, body: 'busy' }, new Error('socket hang up'), { status: 200, body: { channel: {} } }];
        await assignVersionToChannel();
        assert.strictEqual(summary().filter(line => line.startsWith('PATCH')).length, 3);
        assert.match(log[0], /now points to the version \(fingerprint ado-42\)/);
    });

    it('goes through the proxy of the agent, and masks its password', async () => {
        const asked: string[] = [];
        Object.assign(tasks, {
            getHttpProxyConfiguration: (url: string) => { asked.push(url); return { proxyUrl: 'http://proxy.example:8080', proxyUsername: 'user', proxyPassword: 'proxy-password', proxyBypassHosts: [] }; },
        });
        await assignVersionToChannel();
        assert.ok(sent.every(request => request.agent), 'every request needs the proxy agent');
        assert.deepStrictEqual(asked, sent.map(request => request.url.href));
        assert.ok(secrets.includes('proxy-password'));
    });

    it('needs no Packer on the agent', async () => {
        process.env.SCENARIO = JSON.stringify({ inputs: { command: 'hcp_promote' }, noPacker: true });
        const tr = new ttm.MockTestRunner(path.join(__dirname, 'CommandScenario.js'));
        try {
            await tr.runAsync();
        } finally {
            delete process.env.SCENARIO;
        }
        assert.ok(tr.failed, tr.stdout);
        assert.deepStrictEqual(tr.errorIssues, ["Input 'environmentServiceNameHCP' is required for the hcp_promote command."]);
    });
});
