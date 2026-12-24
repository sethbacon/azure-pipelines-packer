import fs = require('fs');

/**
 * Makes the mocked `packer` write `file` when it runs, as the manifest
 * post-processor does. The mock tool runner only replays canned output, and a
 * fixture that writes the manifest up front describes a file left by an EARLIER
 * run, which the task now refuses to publish from (#572).
 */
export function packerWrites(file: string, content: string | Buffer): void {
    // Loaded here rather than imported so nothing in task-lib is pulled in before
    // the calling fixture has started setting up its environment.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { ToolRunner } = require('azure-pipelines-task-lib/mock-toolrunner');
    const original = ToolRunner.prototype.execAsync;
    ToolRunner.prototype.execAsync = function (...args: unknown[]) {
        fs.writeFileSync(file, content);
        return original.apply(this, args);
    };
}
