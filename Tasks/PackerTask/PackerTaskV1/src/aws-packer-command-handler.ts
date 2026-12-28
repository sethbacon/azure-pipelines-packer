import tasks = require('azure-pipelines-task-lib/task');
import { PackerAuthorizationCommandInitializer } from './packer-commands';
import { BasePackerCommandHandler } from './base-packer-command-handler';
import { EnvironmentVariableHelper } from '@4cloudguru/pipeline-task-ado';
import {
    assertIdentityValue,
    neutralizeEnvironmentVariables,
    requireIdentityField,
    requireSecretField,
    requireServiceConnection,
    resolveRoleSessionName,
} from './credential-guards';

/**
 * Environment variables the AWS SDK's default credential chain matches BEFORE
 * the web-identity token file (`resolveCredentials()` in
 * aws/session/credentials.go; same ordering in aws-sdk-go-v2's
 * `resolveCredentialChain`). Any of these left set by a self-hosted agent, a
 * pipeline variable, or this task's own `environmentVariables` passthrough wins
 * outright over a freshly minted federated assertion, so the WIF branch clears
 * them before injecting (#187).
 *
 * AWS_ACCESS_KEY and AWS_SECRET_KEY are older names for the same two keys. The SDK
 * still reads them when the current name is unset (`credAccessEnvKeys` and
 * `credSecretEnvKeys` in config/env_config.go), so clearing only the current names
 * would hand the build to them.
 */
const AWS_STATIC_CREDENTIAL_ENV = [
    'AWS_ACCESS_KEY_ID',
    'AWS_ACCESS_KEY',
    'AWS_SECRET_ACCESS_KEY',
    'AWS_SECRET_KEY',
    'AWS_SESSION_TOKEN',
    'AWS_PROFILE',
    'AWS_DEFAULT_PROFILE',
    'AWS_SHARED_CREDENTIALS_FILE',
] as const;

/** The mirror set: web-identity/role selectors the static-key branch must clear. */
const AWS_FEDERATED_CREDENTIAL_ENV = [
    'AWS_WEB_IDENTITY_TOKEN_FILE',
    'AWS_ROLE_ARN',
    'AWS_SESSION_TOKEN',
    'AWS_PROFILE',
    'AWS_DEFAULT_PROFILE',
    'AWS_SHARED_CREDENTIALS_FILE',
] as const;

/**
 * Redirects the STS client. On the WIF branch STS is sent the raw ADO OIDC token,
 * so an inherited value hands the federated assertion to another host, over plain
 * http if it says so; there it can be replayed against the real STS while valid
 * (#571). Same reasoning as the Azure handler's ARM_METADATA_URL.
 */
const AWS_STS_ENDPOINT_ENV = 'AWS_ENDPOINT_URL_STS';

/**
 * The all-services form, which STS also honours. Cleared only on the WIF branch: the
 * static branch sends no bearer token, only signed requests, and an agent-level
 * AWS_ENDPOINT_URL is how a local AWS emulator is normally selected there.
 */
const AWS_ENDPOINT_ENV = 'AWS_ENDPOINT_URL';

/**
 * A config file can set the same two addresses. Clearing this name leaves the SDK with the
 * default file, ~/.aws/config, which can set them as well, so the WIF branch also tells the
 * SDK to ignore addresses that come from the environment or a config file. It has no setting
 * for STS alone: an address for another service, such as AWS_ENDPOINT_URL_EC2, is ignored
 * too. The static branch leaves both alone, for the reason given above.
 */
const AWS_CONFIG_FILE_ENV = 'AWS_CONFIG_FILE';
const AWS_IGNORE_ENDPOINTS_ENV = 'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS';

/**
 * Injects AWS credentials for the packer-plugin-amazon builders. Static
 * credentials set AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY; Workload Identity
 * Federation writes an OIDC token file and sets the AWS SDK web-identity vars.
 */
export class PackerCommandHandlerAWS extends BasePackerCommandHandler {
    protected readonly serviceInputName = 'environmentServiceNameAWS';

    public async handleProvider(command: PackerAuthorizationCommandInitializer): Promise<void> {
        const authScheme = tasks.getInput("environmentAuthSchemeAWS", false) || "ServiceConnection";
        this.validateAuthScheme(authScheme, "environmentAuthSchemeAWS");

        if (authScheme === "WorkloadIdentityFederation") {
            await this.handleProviderWIF(command);
            return;
        }

        const serviceName = requireServiceConnection(command.serviceProviderName, 'AWS', 'environmentServiceNameAWS');

        // Fail closed rather than injecting an empty credential: the AWS SDK
        // treats a missing AWS_ACCESS_KEY_ID/AWS_SECRET_ACCESS_KEY as "not set"
        // and silently falls back to instance-profile/ambient credentials,
        // authenticating as an unintended (possibly more-privileged) identity.
        const accessKeyId = requireIdentityField(serviceName, "username");
        const secretAccessKey = requireSecretField(serviceName, "password");
        tasks.setSecret(secretAccessKey);

        neutralizeEnvironmentVariables([...AWS_FEDERATED_CREDENTIAL_ENV, AWS_STS_ENDPOINT_ENV], "AWS static");
        EnvironmentVariableHelper.setEnvironmentVariable("AWS_ACCESS_KEY_ID", accessKeyId, false, true);
        EnvironmentVariableHelper.setEnvironmentVariable("AWS_SECRET_ACCESS_KEY", secretAccessKey, true, true);

        // Region: prefer the explicit task input, fall back to the service
        // connection. BOTH are legitimately optional -- `awsRegion` is
        // required=false/defaultValue="" in task.json and the endpoint's own
        // `region` descriptor is isRequired:false, because a template that sets
        // `region` in its amazon-ebs source needs neither. The service-connection
        // read therefore passes optional=true; with optional=false (which is what
        // this used to do) task-lib THROWS on an absent optional field, so the
        // `|| ''` tail was unreachable and an entirely valid configuration aborted
        // inside the credential path with a generic LIB_EndpointAuthNotExist that
        // reads like a broken credential (#194).
        const region = tasks.getInput("awsRegion", false)
            || tasks.getEndpointAuthorizationParameter(serviceName, "region", true)
            || '';
        if (region) {
            EnvironmentVariableHelper.setEnvironmentVariable(
                "AWS_REGION",
                assertIdentityValue(region, `AWS region for service connection '${serviceName}'`));
        }
    }

    private async handleProviderWIF(command: PackerAuthorizationCommandInitializer): Promise<void> {
        // Fail closed like the static path: an empty service connection would
        // otherwise POST to the ADO OIDC endpoint with an empty id and surface
        // a cryptic downstream error instead of a clear misconfiguration.
        const serviceName = requireServiceConnection(command.serviceProviderName, 'AWS', 'environmentServiceNameAWS', 'for Workload Identity Federation');
        // Every input is read and checked before the token is requested: it is a live
        // credential from that moment on (#577, as in the OCI and Azure branches).
        const roleArn = assertIdentityValue(tasks.getInput("awsRoleArn", true), "Input 'awsRoleArn'");
        const region = assertIdentityValue(
            tasks.getInput("awsRegion", false) || tasks.getEndpointAuthorizationParameter(serviceName, "region", true),
            `AWS region (input 'awsRegion' or the region of service connection '${serviceName}')`);
        const sessionName = resolveRoleSessionName("awsSessionName", "ado-packer");
        const tokenFilePath = await this.writeOidcTokenFile(serviceName, 'aws-oidc-token');

        // Clear the static keys FIRST: the SDK matches them before the
        // web-identity token file, so leaving an inherited pair in place would
        // silently discard the assertion just written above (#187).
        neutralizeEnvironmentVariables([...AWS_STATIC_CREDENTIAL_ENV, AWS_CONFIG_FILE_ENV, AWS_ENDPOINT_ENV, AWS_STS_ENDPOINT_ENV], "AWS Workload Identity Federation");
        const ignored = Object.keys(process.env).filter(name => /^AWS_ENDPOINT_URL_/i.test(name));
        if (ignored.length > 0) {
            tasks.warning(`The AWS SDK will ignore ${ignored.join(', ')}, set on the agent: with Workload Identity Federation, service addresses from the environment and from AWS config files are not used. Set the address in the template instead, for example with custom_endpoint_ec2.`);
        }
        EnvironmentVariableHelper.setEnvironmentVariable(AWS_IGNORE_ENDPOINTS_ENV, "true", false, true);

        EnvironmentVariableHelper.setEnvironmentVariable("AWS_ROLE_ARN", roleArn, false, true);
        EnvironmentVariableHelper.setEnvironmentVariable("AWS_WEB_IDENTITY_TOKEN_FILE", tokenFilePath, false, true);
        EnvironmentVariableHelper.setEnvironmentVariable("AWS_REGION", region);
        EnvironmentVariableHelper.setEnvironmentVariable("AWS_ROLE_SESSION_NAME", sessionName);
    }
}
