import { BasePackerCommandHandler } from './base-packer-command-handler';
import { PackerCommandHandlerAzureRM } from './azure-packer-command-handler';
import { PackerCommandHandlerAWS } from './aws-packer-command-handler';
import { PackerCommandHandlerGCP } from './gcp-packer-command-handler';
import { PackerCommandHandlerOCI } from './oci-packer-command-handler';
import { PackerCommandHandlerVSphere } from './vsphere-packer-command-handler';
import { PackerCommandHandlerNone } from './none-packer-command-handler';
import { EnvironmentVariableHelper } from '@4cloudguru/pipeline-task-ado';

export class ParentCommandHandler {
    private activeHandler: BasePackerCommandHandler | null = null;

    public async execute(providerName: string, command: string): Promise<number> {
        const handler = this.createHandler(providerName);
        this.activeHandler = handler;
        try {
            return await handler.executeCommand(command);
        } finally {
            this.emergencyCleanup();
            this.activeHandler = null;
        }
    }

    /** Asks a running Packer process to stop; undefined when there is none to wait for. */
    public interruptRunningCommand(): Promise<void> | undefined {
        return this.activeHandler?.interruptRunningCommand();
    }

    /**
     * Files first, as removing them may depend on the variables; the variables whatever
     * happens. clearTrackedVariables() is keyed on global tracked-variable state, not the
     * active handler, so it is always safe to call.
     */
    public emergencyCleanup(): void {
        try {
            this.activeHandler?.cleanupTempFiles();
        } finally {
            EnvironmentVariableHelper.clearTrackedVariables();
        }
    }

    private createHandler(name: string): BasePackerCommandHandler {
        switch (name) {
            case "azurerm": return new PackerCommandHandlerAzureRM();
            case "aws": return new PackerCommandHandlerAWS();
            case "gcp": return new PackerCommandHandlerGCP();
            case "oci": return new PackerCommandHandlerOCI();
            case "vsphere": return new PackerCommandHandlerVSphere();
            case "none":
            case "": return new PackerCommandHandlerNone();
            default: throw new Error(`Unknown provider type: ${name}`);
        }
    }
}
