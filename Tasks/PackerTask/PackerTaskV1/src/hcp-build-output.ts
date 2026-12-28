import tasks = require('azure-pipelines-task-lib/task');
import { StringDecoder } from 'string_decoder';
import { sanitizeOutputVariableValue } from './output-variables';

/**
 * What Packer prints about the registry. It writes no file with these values. Both lines
 * come from Packer itself, without colour or time, and start at the beginning of the line.
 * Whatever a builder or provisioner prints comes after the name of its build, so it cannot
 * be taken for one of these.
 */
const TRACKING = /^Tracking build on HCP Packer with fingerprint "([^"]*)"$/;
const PUBLISHED = /^--> .+: Published metadata to HCP Packer registry packer\/([^/]+)\/versions\/([^/]+)$/;

/** Later steps paste these values into scripts as text, so only plain identifiers are published (#101). */
const IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** Longer than any line this looks for. The rest of a longer line is dropped, not kept in memory. */
const MAX_LINE_CHARS = 4096;

/**
 * Reads the output of `packer build` as it is printed and keeps only what it says about
 * the HCP Packer registry, because the log of a long build can be very large (#584).
 */
export class HcpBuildOutput {
    private readonly decoder = new StringDecoder('utf8');
    private unfinishedLine = '';
    private fingerprint: string | undefined;
    private bucketName: string | undefined;
    private versionId: string | undefined;

    /** Takes output in pieces of any size; a line may be split between two of them. */
    public write(chunk: string | Buffer): void {
        const lines = (typeof chunk === 'string' ? chunk : this.decoder.write(chunk)).split('\n');
        lines[0] = this.unfinishedLine + lines[0];
        this.unfinishedLine = lines.pop()!.slice(0, MAX_LINE_CHARS);
        for (const line of lines) this.readLine(line);
    }

    /** Sets the output variables for what Packer reported. Does nothing when the template has no registry. */
    public publish(): void {
        this.readLine(this.unfinishedLine);
        this.unfinishedLine = '';
        setIdentifier('hcpPackerFingerprint', this.fingerprint);
        setIdentifier('hcpPackerBucketName', this.bucketName);
        setIdentifier('hcpPackerVersionId', this.versionId);
    }

    private readLine(line: string): void {
        const text = line.replace(/\r$/, '');
        // One run has one version, so the first line of each kind says it all.
        this.fingerprint ??= TRACKING.exec(text)?.[1];
        if (this.bucketName === undefined) {
            [, this.bucketName, this.versionId] = PUBLISHED.exec(text) ?? [];
        }
    }
}

function setIdentifier(name: string, value: string | undefined): void {
    if (value === undefined) return;
    const safeValue = sanitizeOutputVariableValue(value);
    if (safeValue && IDENTIFIER.test(safeValue)) {
        tasks.setVariable(name, safeValue, false, true);
    } else {
        tasks.warning(`Skipping the ${name} output variable: the value Packer reported may contain only letters, digits and . _ - and must start with a letter or digit, because later steps substitute it into scripts as text.`);
    }
}
