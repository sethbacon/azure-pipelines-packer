import fs = require('fs');
import path = require('path');

/** A quoted literal, a block comment, or a line comment -- in that order of precedence. */
const LITERAL_OR_COMMENT = /"(?:\\.|[^"\\\n])*"|\/\*[\s\S]*?(?:\*\/|$)|(?:#|\/\/).*/g;

/** Whether the file contains `text`, or undefined when it cannot be read. */
export function fileContains(filePath: string, workingDirectory: string, text: string): boolean | undefined {
    try {
        return fs.readFileSync(path.resolve(workingDirectory || '.', filePath), 'utf8').includes(text);
    } catch {
        return undefined;
    }
}

/** The last argument of a command line, without its quotes. Packer takes the template there. */
export function lastArgument(commandLine: string): string | undefined {
    return (commandLine.match(/"[^"]*"|[^\s"]+/g) ?? []).pop()?.replace(/^"|"$/g, '');
}

/**
 * Whether the template at `templatePath` refers to `var.<variableName>`, or a legacy JSON one
 * to {{user `<variableName>`}}, anywhere outside a comment. Returns undefined when the template cannot be read.
 *
 * A declared variable that nothing refers to is legal and silent in Packer, so a
 * credential injected into one is simply not used (#332). This is a text scan, not an
 * evaluation: it cannot tell that the reference reaches the right argument of the right
 * source block, only that there is none at all.
 */
export function templateRefersToVariable(templatePath: string, workingDirectory: string, variableName: string): boolean | undefined {
    try {
        const resolved = path.resolve(workingDirectory || '.', templatePath);
        // Packer loads every *.pkr.hcl and *.pkr.json directly inside a directory.
        const files = fs.statSync(resolved).isDirectory()
            ? fs.readdirSync(resolved).filter(name => /\.pkr\.(hcl|json)$/.test(name)).map(name => path.join(resolved, name))
            : [resolved];
        const reference = new RegExp(`\\bvar\\.${variableName}(?![A-Za-z0-9_-])|\\buser\\s+\\\\?[\`"]${variableName}\\\\?[\`"]`);
        return files.some(file => reference.test(
            fs.readFileSync(file, 'utf8').replace(LITERAL_OR_COMMENT, match => (match.startsWith('"') ? match : ' '))));
    } catch {
        return undefined;
    }
}
