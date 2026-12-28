import tasks = require('azure-pipelines-task-lib/task');
import fs = require('fs');
import os = require('os');
import path = require('path');
import { EnvironmentVariableHelper, generateIdToken, replaceSecretFile } from '@4cloudguru/pipeline-task-ado';
import { assertIdentityValue, neutralizeEnvironmentVariables, requireIdentityField, requireSecretField } from './credential-guards';

/** HCP project IDs are UUIDs. */
const HCP_PROJECT_ID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * The token is posted to a URL made from this name, so its shape is checked. Only a
 * service principal that belongs to a project can have a workload identity provider.
 */
const HCP_PROVIDER_PATTERN = /^iam\/project\/[0-9a-f-]{36}\/service-principal\/[\w-]+\/workload-identity-provider\/[\w-]+$/i;

/**
 * Settings of the HCP SDK that would send the client secret, or what it is exchanged for,
 * to another host or without TLS verification. An agent may have them set; they must not
 * apply to credentials that come from a service connection.
 */
const HCP_REDIRECTING_ENV = ['HCP_AUTH_URL', 'HCP_AUTH_TLS', 'HCP_API_ADDRESS', 'HCP_API_HOST', 'HCP_API_TLS'] as const;

/**
 * Azure DevOps tokens last a few minutes. Packer exchanges one for an HCP access token at
 * the start, and reads the token file again when that ends. The file must hold a token that
 * is still valid then, or a long build could not record its result.
 */
const TOKEN_RENEWAL_MS = 2 * 60 * 1000;

/** The file holds a few tokens. Anything much larger is not one the HCP SDK wrote. */
const TOKEN_CACHE_MAX_BYTES = 1024 * 1024;

/** An HCP project, and either the key of a service principal or the provider that trusts the pipeline. */
export type HcpIdentity = { projectId: string } & (
    { clientId: string; clientSecret: string } | { serviceName: string; provider: string }
);

/**
 * Reads and checks the HCP inputs and the service connection. Undefined when no connection
 * is named.
 *
 * The project is required. Without HCP_PROJECT_ID, Packer uses the oldest project the
 * service principal can see and only writes a log line about it.
 */
export function readHcpIdentity(): HcpIdentity | undefined {
    const serviceName = tasks.getInput('environmentServiceNameHCP', false);
    if (!serviceName) return undefined;

    const projectOverride = tasks.getInput('hcpProjectId', false);
    const projectId = projectOverride
        ? assertIdentityValue(projectOverride, "Input 'hcpProjectId'", HCP_PROJECT_ID_PATTERN, 'HCP project ID (a UUID)')
        : requireIdentityField(serviceName, 'projectId', { pattern: HCP_PROJECT_ID_PATTERN, description: 'HCP project ID (a UUID)' });

    const scheme = tasks.getInput('environmentAuthSchemeHCP', false) || 'ServiceConnection';
    if (scheme === 'WorkloadIdentityFederation') {
        const provider = assertIdentityValue(tasks.getInput('hcpWorkloadProviderResourceName', false), "Input 'hcpWorkloadProviderResourceName'",
            HCP_PROVIDER_PATTERN, 'resource name (iam/project/<project ID>/service-principal/<name>/workload-identity-provider/<name>)');
        return { projectId, serviceName, provider };
    }
    if (scheme !== 'ServiceConnection') {
        throw new Error(`Unrecognized authorization scheme '${scheme}' for input 'environmentAuthSchemeHCP'. Valid values: ServiceConnection, WorkloadIdentityFederation`);
    }
    const clientId = requireIdentityField(serviceName, 'username');
    const clientSecret = requireSecretField(serviceName, 'password');
    tasks.setSecret(clientSecret);
    return { projectId, clientId, clientSecret };
}

/**
 * Gives Packer the identity of an HCP service principal, so that it can push build
 * metadata to an HCP Packer registry and read from one (#584). Independent of the
 * `provider` input, because the registry is used next to whichever cloud builds the image.
 */
export class HcpRegistryCredentials {
    private renewal: NodeJS.Timeout | undefined;
    /** Where the HCP SDK saves its access token. Decided once, so that a later change of HOME cannot hide it. */
    private cached: { file: string; section: string; key: string } | undefined;

    /** @param writeTrackedFile writes a file only the agent's user can read, and deletes it after the command. */
    constructor(private readonly writeTrackedFile: (prefix: string, ext: string, content: string) => string) { }

    /** Does nothing unless a connection is named. */
    public async apply(): Promise<void> {
        const identity = readHcpIdentity();
        if (!identity) return;
        if ('provider' in identity) {
            await this.applyWorkloadIdentity(identity.serviceName, identity.provider);
        } else {
            this.applyClientSecret(identity.clientId, identity.clientSecret);
        }
        EnvironmentVariableHelper.setEnvironmentVariable('HCP_PROJECT_ID', identity.projectId, false, true);
        this.forgetAccessToken();
    }

    /** Runs after the command, and again when the job is cancelled. Must not throw or wait. */
    public cleanup(): void {
        clearInterval(this.renewal);
        this.renewal = undefined;
        this.forgetAccessToken();
        this.cached = undefined;
    }

    private applyClientSecret(clientId: string, clientSecret: string): void {
        neutralizeEnvironmentVariables([...HCP_REDIRECTING_ENV, 'HCP_CRED_FILE'], 'HCP');
        EnvironmentVariableHelper.setEnvironmentVariable('HCP_CLIENT_ID', clientId, false, true);
        EnvironmentVariableHelper.setEnvironmentVariable('HCP_CLIENT_SECRET', clientSecret, true, true);
        this.cached = { file: tokenCacheFile(), section: 'service-principals', key: clientId };
    }

    /** Packer exchanges the Azure DevOps token for an HCP access token itself, as this file tells it to. */
    private async applyWorkloadIdentity(serviceName: string, provider: string): Promise<void> {
        const tokenFile = this.writeTrackedFile('hcp-oidc-token', 'jwt', await requestToken(serviceName));
        const credentialFile = this.writeTrackedFile('hcp-credentials', 'json', JSON.stringify({
            scheme: 'workload',
            workload: { provider_resource_name: provider, file: { path: tokenFile } },
        }));

        // The client ID and secret come first in the SDK, so an inherited pair would replace the token.
        neutralizeEnvironmentVariables([...HCP_REDIRECTING_ENV, 'HCP_CLIENT_ID', 'HCP_CLIENT_SECRET'], 'HCP Workload Identity Federation');
        EnvironmentVariableHelper.setEnvironmentVariable('HCP_CRED_FILE', credentialFile, false, true);
        this.cached = { file: tokenCacheFile(), section: 'workloads', key: provider };
        this.renewal = setInterval(() => void this.renewToken(serviceName, tokenFile), TOKEN_RENEWAL_MS).unref();
    }

    private async renewToken(serviceName: string, tokenFile: string): Promise<void> {
        try {
            const token = await requestToken(serviceName);
            // The command may have ended in the meantime, and the files with it.
            if (!this.renewal) return;
            // Replaced in one step, because Packer can read the file at any moment.
            fs.renameSync(this.writeTrackedFile('hcp-oidc-token', 'jwt', token), tokenFile);
        } catch (error) {
            tasks.warning(`Could not renew the Azure DevOps token for HCP; trying again in ${TOKEN_RENEWAL_MS / 60_000} minutes. ${error}`);
        }
    }

    /**
     * The HCP SDK saves its access token in the home folder of the agent's user, under the
     * client ID or the provider name, and has no setting to turn that off. On a self-hosted
     * agent a later job could use the token without having access to the service connection.
     * Also called before Packer runs, in case an earlier job was killed.
     */
    private forgetAccessToken(): void {
        if (!this.cached) return;
        const { file, section, key } = this.cached;
        try {
            if (fs.statSync(file).size > TOKEN_CACHE_MAX_BYTES) throw new Error(`it is larger than ${TOKEN_CACHE_MAX_BYTES} bytes`);
            const cache = parseTokenCache(fs.readFileSync(file, 'utf8'));
            if (!cache?.[section]?.[key]) return;
            delete cache[section][key];
            replaceSecretFile(file, JSON.stringify(cache));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
                tasks.warning(`Could not remove the HCP access token that Packer saved in '${file}': ${error}`);
            }
        }
    }
}

/** The path is fixed in the HCP SDK. */
function tokenCacheFile(): string {
    return path.join(os.homedir(), '.config', 'hcp', 'creds-cache.json');
}

/** JSON.parse quotes the text around a mistake in its message, and this text holds tokens. */
function parseTokenCache(text: string): Record<string, Record<string, unknown>> | undefined {
    try {
        return JSON.parse(text);
    } catch {
        throw new Error('it is not valid JSON');
    }
}

/** Requests the Azure DevOps token that HCP exchanges for an access token. */
export async function requestToken(serviceName: string): Promise<string> {
    const token = await generateIdToken(serviceName);
    tasks.setSecret(token);
    return token;
}
