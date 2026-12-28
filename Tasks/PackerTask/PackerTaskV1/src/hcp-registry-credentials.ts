import tasks = require('azure-pipelines-task-lib/task');
import { EnvironmentVariableHelper } from '@4cloudguru/pipeline-task-ado';
import { assertIdentityValue, neutralizeEnvironmentVariables, requireIdentityField, requireSecretField } from './credential-guards';

/** HCP project IDs are UUIDs. */
const HCP_PROJECT_ID_PATTERN = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/**
 * Settings of the HCP SDK that would send the client secret, or what it is exchanged for,
 * to another host or without TLS verification, plus the other way to sign in. An agent may
 * have them set; they must not apply to credentials that come from a service connection.
 */
const HCP_COMPETING_ENV = [
    'HCP_AUTH_URL', 'HCP_AUTH_TLS', 'HCP_API_ADDRESS', 'HCP_API_HOST', 'HCP_API_TLS', 'HCP_CRED_FILE',
] as const;

/**
 * Gives Packer the credentials of an HCP service principal, so that it can push build
 * metadata to an HCP Packer registry and read from one (#584). Independent of the
 * `provider` input, because the registry is used next to whichever cloud builds the image.
 * Does nothing unless a connection is named.
 *
 * The project is required. Without HCP_PROJECT_ID, Packer uses the oldest project the
 * service principal can see and only writes a log line about it.
 */
export function applyHcpRegistryCredentials(): void {
    const serviceName = tasks.getInput('environmentServiceNameHCP', false);
    if (!serviceName) return;

    const projectOverride = tasks.getInput('hcpProjectId', false);
    const projectId = projectOverride
        ? assertIdentityValue(projectOverride, "Input 'hcpProjectId'", HCP_PROJECT_ID_PATTERN, 'HCP project ID (a UUID)')
        : requireIdentityField(serviceName, 'projectId', { pattern: HCP_PROJECT_ID_PATTERN, description: 'HCP project ID (a UUID)' });
    const clientId = requireIdentityField(serviceName, 'username');
    const clientSecret = requireSecretField(serviceName, 'password');
    tasks.setSecret(clientSecret);

    neutralizeEnvironmentVariables(HCP_COMPETING_ENV, 'HCP');
    EnvironmentVariableHelper.setEnvironmentVariable('HCP_CLIENT_ID', clientId, false, true);
    EnvironmentVariableHelper.setEnvironmentVariable('HCP_CLIENT_SECRET', clientSecret, true, true);
    EnvironmentVariableHelper.setEnvironmentVariable('HCP_PROJECT_ID', projectId, false, true);
}
