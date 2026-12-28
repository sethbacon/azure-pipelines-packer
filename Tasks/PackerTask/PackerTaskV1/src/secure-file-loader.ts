import tasks = require('azure-pipelines-task-lib/task');
import { tightenFilePermissions } from '@4cloudguru/pipeline-task-ado';
import { maskSecureVarFileValues } from './secure-var-file-masking';

export interface ISecureFileLoader {
    downloadSecureFile(secureFileId: string): Promise<string>;
    deleteSecureFile(secureFileId: string): void;
}

/**
 * Downloads a secure file from the ADO Secure Files library and returns its temp path.
 * Wraps azure-pipelines-tasks-securefiles-common for mockability.
 */
export class SecureFileLoader implements ISecureFileLoader {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- dynamic require of untyped securefiles-common
    private helpers: any;

    constructor() {
        // #108: on a proxy-configured agent, this library's own SecureFileHelpers
        // unconditionally sets `ignoreSslError: true` on its ADO WebApi connection
        // whenever tl.getHttpProxyConfiguration() returns a proxy -- disabling TLS
        // certificate validation for this download, which carries the job's
        // SystemVssConnection token and returns the user's secret var-file. That is
        // upstream (Microsoft) library behavior; this constructor has no override
        // point to opt out of it. Documented in SECURITY.md, not fixed here.
        const { SecureFileHelpers } = require('azure-pipelines-tasks-securefiles-common/securefiles-common');
        this.helpers = new SecureFileHelpers();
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
