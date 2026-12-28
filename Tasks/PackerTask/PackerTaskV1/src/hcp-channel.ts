import tasks = require('azure-pipelines-task-lib/task');
import { createProxyTunnelAgent, httpsRequest, isRetryableHttpStatus, retryAsync, truncateForLog, validateUrlPathSegment } from '@4cloudguru/pipeline-task-core';
import { HcpIdentity, readHcpIdentity, requestToken } from './hcp-registry-credentials';

/** The addresses Packer uses itself. The task sends credentials to them, so they cannot be changed. */
const HCP_API = 'https://api.cloud.hashicorp.com';
const HCP_TOKEN_URL = 'https://auth.idp.hashicorp.com/oauth2/token';
const HCP_AUDIENCE = 'https://api.hashicorp.cloud';

const TIMEOUT_MS = 30_000;

/**
 * Points a channel of an HCP Packer bucket at a version (#584). Packer has no command for
 * this. Consumers read an image through its channel, so this is what releases one after it
 * was tested. Does not run Packer.
 */
export async function assignVersionToChannel(): Promise<void> {
    const identity = readHcpIdentity();
    if (!identity) {
        throw new Error("Input 'environmentServiceNameHCP' is required for the hcp_promote command.");
    }
    const [bucket, channel, fingerprint] = ['hcpBucketName', 'hcpChannelName', 'hcpVersionFingerprint']
        .map(name => validateUrlPathSegment(name, tasks.getInput(name, false) ?? ''));

    const headers = { Authorization: `Bearer ${await signIn(identity)}` };
    const organization = await findOrganization(headers);
    const url = `${HCP_API}/packer/2023-01-01/organizations/${organization}/projects/${identity.projectId}/buckets/${bucket}/channels/${channel}`;
    const answer = await request<{ channel?: { version?: { name?: string } } }>('PATCH', url, headers, {
        version_fingerprint: fingerprint,
        update_mask: 'versionFingerprint',
    });
    const version = truncateForLog(answer.channel?.version?.name ?? 'the version');
    console.log(`Channel '${channel}' of HCP Packer bucket '${bucket}' now points to ${version} (fingerprint ${fingerprint}).`);
}

/** Gets an HCP access token in the same way as Packer does. */
async function signIn(identity: HcpIdentity): Promise<string> {
    let answer: { access_token?: string };
    if ('provider' in identity) {
        answer = await request('POST', `${HCP_API}/2019-12-10/${identity.provider}/exchange-token`, {}, { jwt_token: await requestToken(identity.serviceName) });
    } else {
        const key = Buffer.from(`${encodeURIComponent(identity.clientId)}:${encodeURIComponent(identity.clientSecret)}`).toString('base64');
        tasks.setSecret(key);
        answer = await request('POST', HCP_TOKEN_URL, { Authorization: `Basic ${key}` },
            new URLSearchParams({ grant_type: 'client_credentials', audience: HCP_AUDIENCE }));
    }
    if (!answer.access_token) throw new Error('HCP answered the sign-in without an access token.');
    tasks.setSecret(answer.access_token);
    return answer.access_token;
}

/** A service principal belongs to one organization. Packer finds it in the same way. */
async function findOrganization(headers: Record<string, string>): Promise<string> {
    const { organizations = [] } = await request<{ organizations?: { id: string }[] }>('GET', `${HCP_API}/resource-manager/2019-12-10/organizations`, headers);
    if (organizations.length !== 1) {
        throw new Error(`Expected the HCP service principal to belong to one organization, but HCP listed ${organizations.length}.`);
    }
    return validateUrlPathSegment('HCP organization ID', organizations[0].id);
}

/** Every request here can be sent twice without harm, so a failure that may pass is tried again. */
async function request<T>(method: string, address: string, headers: Record<string, string>, content?: object): Promise<T> {
    const url = new URL(address);
    const form = content instanceof URLSearchParams;
    const { status, body } = await retryAsync(() => httpsRequest({
        method,
        url,
        headers: { Accept: 'application/json', 'Content-Type': form ? 'application/x-www-form-urlencoded' : 'application/json', ...headers },
        body: content && Buffer.from(form ? content.toString() : JSON.stringify(content)),
        timeoutMs: TIMEOUT_MS,
        rejectUnauthorized: true,
        agent: createProxyTunnelAgent(tasks.getHttpProxyConfiguration(address), { tunnelTimeoutMs: TIMEOUT_MS, registerSecret: secret => tasks.setSecret(secret) }),
    }), { retries: 2, retryResult: answer => isRetryableHttpStatus(answer.status) });

    let answer: (T & { message?: string }) | undefined;
    try {
        answer = JSON.parse(body);
    } catch {
        // Not from the API, for example the error page of a proxy. Reported below.
    }
    if (status < 200 || status > 299 || !answer) {
        throw new Error(`HCP did not accept ${method} ${url.pathname}: HTTP ${status}: ${truncateForLog(answer?.message ?? body)}`);
    }
    return answer;
}
