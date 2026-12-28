import tasks = require('azure-pipelines-task-lib/task');
import { EnvironmentVariableHelper, readUrlInput } from '@4cloudguru/pipeline-task-ado';

/**
 * The `environmentVariables` passthrough policy: which operator-supplied names
 * may reach packer, which are warned about, and which fail the task outright.
 * Extracted from BasePackerCommandHandler (#113).
 *
 * This is a security surface, not plumbing. It runs in executeCommand() BEFORE
 * handleProvider(), so a name that selects an identity would otherwise land in a
 * provider SDK's credential chain ahead of the credential this task mints.
 * PassthroughEnvClassificationL0 drives it directly, table-driven over
 * REJECT/WARN/ALLOW rows.
 */

/**
 * Prefixes/names this task manages itself; a passthrough value here would
 * shadow a real credential.
 *
 * `/^ARM_/` is deliberately NOT in this list (#207). `packer-plugin-azure`'s
 * identity fields (client_id/client_secret/client_jwt/tenant_id/etc.) are
 * HCL-only, and the Azure handler injects only `PKR_VAR_arm_*` — so no
 * handler in this codebase ever sets or overwrites a bare `ARM_*` identity
 * value, and warning that this task "also manages" one was mostly
 * accurate but overstated: `ARM_METADATA_URL` IS a bare env var the plugin
 * reads directly (`setCloudEnvironment()`, verified against upstream
 * `builder/azure/common/client/config.go`), just not for credential fields
 * (#333). The Azure handler neutralizes it explicitly rather than relying
 * on this list. A bare `ARM_*` passthrough is still refused, one check
 * earlier and more strongly, by IDENTITY_SELECTING_ENV_PATTERNS below: an
 * operator setting one has mistaken this extension for the Terraform one
 * (where `ARM_*` genuinely is the provider's native convention) and their
 * credential would silently do nothing.
 */
const MANAGED_ENV_PATTERNS = [
    /^AWS_/i, /^GOOGLE_/i, /^PKR_VAR_oci_/i, /^PKR_VAR_vsphere_/i, /^PKR_VAR_arm_/i, /PROXY$/i,
    // Not all of HCP_*: HCP_PACKER_BUCKET_NAME and its like are ordinary settings (#584).
    /^HCP_(CLIENT_ID|CLIENT_SECRET|PROJECT_ID|CRED_FILE)$/i
];

/**
 * A passthrough key whose NAME looks secret-shaped, independent of whether it
 * collides with a name this task manages (#108). An arbitrary credential under
 * an unmanaged name -- DIGITALOCEAN_TOKEN, PKR_VAR_ssh_password -- gets neither
 * the throw above nor the warning below, and reaches the agent unmasked. This
 * is a heuristic, not a classification: it can both under-match (a value named
 * plainly) and over-match (a non-secret path literally named *_KEY). Over-
 * matching costs nothing but an unnecessary *** in the log; under-matching is
 * the reason `environmentVariables`' own helpMarkDown tells operators not to
 * put secrets here at all -- this is defense-in-depth on top of that guidance,
 * not a substitute for it.
 */
const SECRET_SHAPED_KEY_PATTERN = /TOKEN|SECRET|PASSWORD|KEY/i;

/**
 * The subset of managed names that SELECT AN IDENTITY rather than merely
 * configure one. These are rejected outright instead of warned about (#187).
 *
 * A warning was never sufficient here: `applyEnvironmentVariables()` runs in
 * `executeCommand()` BEFORE `handleProvider()`, and while a provider handler
 * does overwrite the variables it sets, it historically never cleared the
 * ones belonging to a DIFFERENT auth scheme. A passthrough
 * `AWS_ACCESS_KEY_ID` therefore survived into the AWS SDK's credential chain,
 * which matches static env credentials strictly before the web-identity token
 * file -- silently defeating Workload Identity Federation on the path
 * operators are told is the safer one. The handlers now neutralize competing
 * variables too (credential-guards.ts), but a value that names an identity has
 * no legitimate reason to arrive through a builder-settings passthrough at all,
 * so it fails the task instead.
 *
 * Every pattern is case-insensitive (#573): Windows environment names are, so
 * `aws_access_key_id` there IS `AWS_ACCESS_KEY_ID`.
 */
const IDENTITY_SELECTING_ENV_PATTERNS = [
    /^AWS_(ACCESS_KEY(_ID)?|SECRET(_ACCESS)?_KEY|SESSION_TOKEN|(DEFAULT_)?PROFILE|SHARED_CREDENTIALS_FILE|WEB_IDENTITY_TOKEN_FILE|ROLE_ARN|ROLE_SESSION_NAME)$/i,
    // Where the SDK sends its requests, STS included: on the WIF branch that is where
    // the raw OIDC token is posted (#571). AWS_CONFIG_FILE can set the same endpoints,
    // and select a role or an external credential process besides.
    /^AWS_ENDPOINT_URL(_\w+)?$/i,
    /^AWS_CONFIG_FILE$/i,
    /^GOOGLE_(APPLICATION_CREDENTIALS|CREDENTIALS|OAUTH_ACCESS_TOKEN|GHA_CREDS_PATH)$/i,
    /^CLOUDSDK_AUTH_/i,
    /^PKR_VAR_arm_(client_id|client_secret|client_jwt|client_cert_path|tenant_id|subscription_id|oidc_request_url|oidc_request_token|use_azure_cli_auth)$/i,
    /^PKR_VAR_oci_/i,
    /^PKR_VAR_vsphere_(server|user|password|insecure_connection)$/i,
    /^OCI_CLI_/i,
    /^ARM_/i,
    // Where the HCP client secret is sent, and whether TLS is verified on the way (#584).
    /^HCP_(AUTH_URL|AUTH_TLS|API_ADDRESS|API_HOST|API_TLS)$/i,
    // applyEnvironmentVariables() runs before any command dispatch, and every
    // dispatched command resolves its packer binary via packer.ts's
    // createToolRunner() -> tasks.which("packer", true), which searches
    // process.env.PATH at call time. A passthrough PATH therefore selects
    // WHICH packer binary this task's own tool resolution finds -- the same
    // class of identity selection as the other entries above (#339).
    /^PATH$/i,
];

/**
 * Names that belong to the agent or alter how a process runs (#573). The
 * passthrough writes to THIS process's environment before the task requests its
 * OIDC token and writes its credential files, so these decide where the job's
 * access token is sent (SYSTEM_COLLECTIONURI, SYSTEM_OIDCREQUESTURI), where secret
 * files are written (AGENT_TEMPDIRECTORY), whether TLS is verified
 * (NODE_TLS_REJECT_UNAUTHORIZED), and what code a child process loads (LD_PRELOAD).
 *
 * BUILD_* is deliberately limited to the one name this task reads (it goes into the
 * derived AWS role session name): `BUILD_VERSION` and the like are ordinary
 * builder settings.
 */
const PROTECTED_ENV_PATTERNS = [
    /^(SYSTEM|AGENT|ENDPOINT|INPUT|SECUREFILE|VSTS)_/i,
    /^BUILD_BUILDID$/i,
    /^NODE_(OPTIONS|TLS_REJECT_UNAUTHORIZED|EXTRA_CA_CERTS)$/i,
    /^(LD|DYLD)_/i,
];

/**
 * The home folder. The cloud SDKs look there for credentials when they are given none
 * (~/.aws, ~/.oci, ~/.config/gcloud or %APPDATA%\gcloud, ~/.config/hcp), and the HCP SDK saves
 * its access token there, which this task has to find again to remove it.
 */
const HOME_ENV_PATTERN = /^(HOME|USERPROFILE|APPDATA)$/i;

/**
 * Accepted, because each has an ordinary use, such as a private certificate authority or a
 * plugin folder per job. But they decide which plugins Packer runs and which servers it
 * trusts while it holds the credentials, so the log says that they are set.
 */
const TRUST_ENV_PATTERN = /^(PACKER_(PLUGIN_PATH|CONFIG|CONFIG_DIR)|XDG_CONFIG_HOME|SSL_CERT_(FILE|DIR))$/i;

/** `-` and `.` are allowed because Packer variable names can contain dashes (`PKR_VAR_my-name`). */
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_.-]*$/;

/**
 * The last line of a pasted key or certificate: base64 whose padding looks like the `=` of
 * an assignment. The name pattern alone would accept it and the key material would become a
 * variable name. Real names of this shape are excluded by asking for a mix of cases and a digit.
 */
function looksLikeBase64Tail(line: string): boolean {
    return /^[A-Za-z0-9+/]+==$/.test(line)
        || (line.length % 4 === 0 && /^(?=.*[a-z])(?=.*[A-Z])(?=.*[0-9])[A-Za-z0-9+/]{23,}=$/.test(line));
}

/** Sets any user-provided passthrough environment variables (tracked for cleanup). */
export function applyPassthroughEnvironmentVariables(): void {
    const env = readUrlInput("environmentVariables", false);
    if (!env) return;
    for (const [index, line] of env.split('\n').entries()) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const idx = trimmed.indexOf('=');
        const key = trimmed.substring(0, Math.max(idx, 0)).trim();
        if (!ENV_NAME_PATTERN.test(key) || looksLikeBase64Tail(trimmed)) {
            // Never the text itself: this is what the second line of a pasted key looks like (#577).
            tasks.warning(`Ignoring line ${index + 1} of 'environmentVariables' (${trimmed.length} characters): expected NAME=value, with a name made of letters, digits, '_', '-' and '.'. A value cannot span lines.`);
            continue;
        }
        const value = trimmed.substring(idx + 1).trim();
        if (IDENTITY_SELECTING_ENV_PATTERNS.some((p) => p.test(key))) {
            throw new Error(`'environmentVariables' sets '${key}', which selects a cloud identity. Credentials must come from a service connection: this task resolves them per provider and masks them, whereas a passthrough value is unmasked and can take precedence over the service connection's own credentials in the provider SDK's resolution order. Remove '${key}' from 'environmentVariables' and configure the service connection instead.`);
        }
        if (PROTECTED_ENV_PATTERNS.some((p) => p.test(key))) {
            throw new Error(`'environmentVariables' sets '${key}', which belongs to the pipeline agent or changes how processes run. Setting it here could redirect this job's access token or its credential files. Remove '${key}' from 'environmentVariables'; if the agent itself needs this setting, configure it on the agent.`);
        }
        if (HOME_ENV_PATTERN.test(key)) {
            throw new Error(`'environmentVariables' sets '${key}'. Cloud SDKs look for credentials in the home folder, so another one can change the identity a build uses. Remove '${key}' from 'environmentVariables'. To give Packer its own folder for plugins and settings, set PACKER_CONFIG_DIR or PACKER_PLUGIN_PATH; to change the home folder, set it on the agent.`);
        }
        if (TRUST_ENV_PATTERN.test(key)) {
            tasks.warning(`'environmentVariables' sets '${key}', which decides which plugins Packer runs or which certificates it trusts. Packer has this step's credentials while it runs, so point it only at a location that untrusted code cannot change.`);
        }
        if (MANAGED_ENV_PATTERNS.some((p) => p.test(key))) {
            // Deliberately NOT promising an overwrite: the previous wording
            // ("will be overwritten by the provider handler") was true for
            // AWS_REGION but false for the variables that actually decide
            // identity, which is what made it misleading (#187). Those names
            // are now rejected above; what reaches here only configures an
            // already-chosen identity.
            tasks.warning(`'environmentVariables' sets '${key}', a name this task also manages. A provider handler may replace it during build/validate/console/custom, and it persists unmasked for commands that don't authenticate. Use 'environmentVariables' for non-secret builder settings only.`);
        }
        if (value && SECRET_SHAPED_KEY_PATTERN.test(key)) {
            tasks.setSecret(value);
        }
        EnvironmentVariableHelper.setEnvironmentVariable(key, value);
    }
}
