/**
 * Checks for inputs that reach Packer as bare positional arguments. Go's flag parser reads
 * a leading dash there as an option, so a value fed from a queue-time variable could add
 * one: `-path=<file>` turns `plugins install` into installing a local binary (#580).
 */
export function assertPositional(inputName: string, value: string): string {
    if (value.startsWith('-')) {
        throw new Error(`${inputName} must not start with '-', because Packer would read it as an option. Put options in commandOptions; for a file whose name starts with '-', use './<name>'.`);
    }
    return value;
}

const PLUGIN_SOURCE = /^[A-Za-z0-9][A-Za-z0-9.-]*(\/[A-Za-z0-9_][A-Za-z0-9_-]*){2,}$/;

/** host/namespace/type. The value is not repeated, because it may hold a URL with credentials. */
export function assertPluginSource(source: string): string {
    if (!PLUGIN_SOURCE.test(source)) {
        throw new Error("pluginSource is not a plugin source address. Use host/namespace/type, for example github.com/hashicorp/azure.");
    }
    return source;
}

const VERSION_TERM = '\\s*(?:[=!<>]=?|~>)?\\s*v?\\d[0-9A-Za-z.+-]*\\s*';
const PLUGIN_VERSION = new RegExp(`^${VERSION_TERM}(?:,${VERSION_TERM})*$`);

export function assertPluginVersion(version: string): string {
    if (!PLUGIN_VERSION.test(version)) {
        throw new Error(`pluginVersion ${JSON.stringify(version.slice(0, 100))} is not a version constraint. Examples: 2.1.0, ~> 2.0, ">= 2.0, < 3.0".`);
    }
    return version;
}
