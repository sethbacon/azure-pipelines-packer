import fs = require('fs');
import path = require('path');
import { isWithinWorkingDirectory } from './path-containment';

/** Whether `packer fix` printed a template, as opposed to one of its error messages. */
export function isJsonTemplate(text: string): boolean {
    try {
        const parsed: unknown = JSON.parse(text);
        return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed);
    } catch {
        return false;
    }
}

/**
 * Replaces a file in one step, so that an interrupted write cannot leave half a template.
 * The new content is staged in a private directory beside the target, because a rename
 * works only within one file system. Containment is checked here too, next to the write.
 */
export function replaceFile(target: string, content: string, workingDirectory: string): void {
    if (!isWithinWorkingDirectory(target, workingDirectory)) {
        throw new Error(`Refusing to write '${target}': it is outside the working directory.`);
    }
    const staging = fs.mkdtempSync(path.join(path.dirname(target), '.packer-fix-'));
    try {
        const staged = path.join(staging, path.basename(target));
        const mode = fs.existsSync(target) ? fs.statSync(target).mode : undefined;
        fs.writeFileSync(staged, content, { flag: 'wx', mode });
        fs.renameSync(staged, target);
    } finally {
        fs.rmSync(staging, { recursive: true, force: true });
    }
}
