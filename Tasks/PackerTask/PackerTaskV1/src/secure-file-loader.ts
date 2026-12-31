import tasks = require('azure-pipelines-task-lib/task');
import { tightenFilePermissions } from '@4cloudguru/pipeline-task-ado';
import { maskSecureVarFileValues } from './secure-var-file-masking';

export interface ISecureFileLoader {
    downloadSecureFile(secureFileId: string): Promise<string>;
    deleteSecureFile(secureFileId: string): void;
}

/**
 * Behind a proxy the vendored helper connects with `ignoreSslError: true`, so anybody on
 * the way could read the job's access token and the secure file, or replace the file (#108).
 * Builds the same connection again without that. WebApi itself still turns verification
 * off for an agent that was configured with `--sslskipcertvalidation`, and trusts the
 * certificate authority of one configured with `--sslcacert`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped securefiles-common helper
function withCertificateVerification(helpers: any): any {
    const { serverUrl, authHandler, options, constructor: WebApi } = helpers.serverConnection;
    helpers.serverConnection = new WebApi(serverUrl, authHandler, { ...options, ignoreSslError: false });
    return helpers;
}

/**
 * Downloads a secure file from the ADO Secure Files library and returns its temp path.
 * Wraps azure-pipelines-tasks-securefiles-common for mockability.
 */
export class SecureFileLoader implements ISecureFileLoader {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic require of untyped securefiles-common
    private helpers: any;

    constructor() {
        const { SecureFileHelpers } = require('azure-pipelines-tasks-securefiles-common/securefiles-common');
        this.helpers = withCertificateVerification(new SecureFileHelpers());
    }

    public async downloadSecureFile(secureFileId: string): Promise<string> {
        tasks.debug(`Downloading secure file: ${secureFileId}`);
        const filePath = await this.helpers.downloadSecureFile(secureFileId);
        // The secure file (which may carry secrets in a .pkrvars file) is
        // downloaded by the upstream library with default (typically 0644)
        // permissions and never tightened, unlike this task's own secret temp
        // files (temp-secret-file-manager.ts). Chmod it to 0600 before packer ever sees it (#103).
        tightenFilePermissions(filePath);
        tasks.debug(`Secure file downloaded to: ${filePath}`);
        return filePath;
    }

    public deleteSecureFile(secureFileId: string): void {
        try {
            this.helpers.deleteSecureFile(secureFileId);
            tasks.debug(`Deleted secure file: ${secureFileId}`);
        } catch (err) {
            // The downloaded file carries user secrets; a failed cleanup leaves it
            // on disk, so surface this above debug (#104).
            tasks.warning(`Failed to delete secure file ${secureFileId}: ${err}`);
        }
    }
}

/**
 * If a secureVarsFile input is set, downloads it and returns `-var-file=<path>`.
 * Returns null if no secure file is configured.
 */
export async function getSecureVarFileArgs(loader?: ISecureFileLoader): Promise<{ varFileArg: string; secureFileId: string } | null> {
    const secureFileId = tasks.getInput("secureVarsFile", false);
    if (!secureFileId) {
        return null;
    }

    const secureFileLoader = loader || new SecureFileLoader();
    const filePath = await secureFileLoader.downloadSecureFile(secureFileId);
    // task.json steers secrets into this file ("For sensitive values use
    // secureVarsFile"), but nothing ever registered its CONTENTS with the
    // masker — only the file's permissions were tightened. Register every
    // scalar string value BEFORE the path reaches packer, so a value packer
    // echoes (HCL diagnostics, `console` output, PACKER_LOG=1) is masked.
    maskSecureVarFileValues(filePath);
    return { varFileArg: `-var-file=${filePath}`, secureFileId };
}
