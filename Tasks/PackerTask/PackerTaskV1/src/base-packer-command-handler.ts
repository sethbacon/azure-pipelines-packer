import { PackerToolHandler, IPackerToolHandler } from './packer';
import { ToolRunner, IExecOptions } from 'azure-pipelines-task-lib/toolrunner';
import { PackerBaseCommandInitializer, PackerAuthorizationCommandInitializer } from './packer-commands';
import { TempSecretFileManager } from './temp-secret-file-manager';
import { isWithinWorkingDirectory } from './path-containment';
import { fileContains, lastArgument, templateRefersToVariable } from './template-references';
import { sanitizeOutputVariableValue, captureManifestState, setBuildOutputs } from './output-variables';
import { applyPassthroughEnvironmentVariables } from './environment-variable-policy';
import { getSecureVarFileArgs } from './secure-file-loader';
import { assertPluginSource, assertPluginVersion, assertPositional } from './positional-arguments';
import { isJsonTemplate, replaceFile } from './fix-output';
import { HcpBuildOutput } from './hcp-build-output';
import { assignVersionToChannel } from './hcp-channel';
import { HcpRegistryCredentials } from './hcp-registry-credentials';
import { EnvironmentVariableHelper, generateIdToken, getBoolInputDefaultTrue, readSecretInput, readUrlInput } from '@4cloudguru/pipeline-task-ado';
import tasks = require('azure-pipelines-task-lib/task');
import path = require('path');
import fs = require('fs');

export abstract class BasePackerCommandHandler {
    packerToolHandler: IPackerToolHandler;
    protected readonly tempSecretFiles = new TempSecretFileManager();

    /**
     * The live tracked-temp-file array, delegated to TempSecretFileManager (#113).
     * Kept as `tempFiles` and kept LIVE: a subclass fixture pushes to it directly
     * and two suites read it reflectively, so a copy would silently stop tracking.
     */
    protected get tempFiles(): string[] {
        return this.tempSecretFiles.trackedFiles;
    }

    /**
     * The input that names this provider's service connection, or undefined when it has none.
     * Abstract, so a new provider cannot compile without stating it (#584).
     */
    protected abstract readonly serviceInputName: string | undefined;

    /** Injects provider credentials as environment variables for commands that build/evaluate. */
    abstract handleProvider(command: PackerAuthorizationCommandInitializer): Promise<void>;

    constructor() {
        this.packerToolHandler = new PackerToolHandler(tasks);
    }

    // --- Shared helpers ---

    protected getWorkingDirectory(): string {
        return tasks.getInput("workingDirectory") || '';
    }

    /** The trailing template path/dir argument. Defaults to the current directory. */
    protected getTemplatePath(): string {
        return assertPositional('templatePath', tasks.getInput("templatePath") || '.');
    }


    /**
     * Reads a boolean input that defaults to `true` when unset.
     *
     * Delegates to the shared `getBoolInputDefaultTrue` from
     * @4cloudguru/pipeline-task-ado. The former local body compared against the
     * lowercase literal `'true'`, so the capitalized form YAML produces for an
     * unquoted `fmtCheck: true` read as FALSE and silently skipped the check
     * (#331). Kept as a thin protected method so subclasses keep their call
     * shape; the parsing itself is no longer this repo's to get wrong.
     */
    protected getBoolInputDefaultTrue(name: string): boolean {
        return getBoolInputDefaultTrue(name);
    }

    /** Auth schemes of the AWS, GCP and OCI handlers (each supports static-credential and WIF service connections). */
    protected static readonly VALID_AUTH_SCHEMES = ["ServiceConnection", "WorkloadIdentityFederation"] as const;

    protected validateAuthScheme(scheme: string, inputName: string): void {
        if (!(BasePackerCommandHandler.VALID_AUTH_SCHEMES as readonly string[]).includes(scheme)) {
            throw new Error(`Unrecognized authorization scheme '${scheme}' for input '${inputName}'. Valid values: ${BasePackerCommandHandler.VALID_AUTH_SCHEMES.join(", ")}`);
        }
    }

    /**
     * `pluginsSubCommand`'s task.json declaration is `type: pickList`, which is
     * a UI-only affordance -- a YAML pipeline can still supply any string, and
     * that value is interpolated into `createBaseCommand()`'s command name and
     * eventually reaches `packer.ts`'s `toolRunner.line(command.name)`, which
     * word-splits on whitespace. An unvalidated value like `install --extra-flag`
     * therefore tokenizes into extra argv entries (#339).
     */
    protected static readonly VALID_PLUGINS_SUBCOMMANDS = ["install", "installed", "remove", "required"] as const;

    protected validatePluginsSubCommand(subCommand: string): void {
        if (!(BasePackerCommandHandler.VALID_PLUGINS_SUBCOMMANDS as readonly string[]).includes(subCommand)) {
            throw new Error(`Unrecognized plugins sub-command '${subCommand}' for input 'pluginsSubCommand'. Valid values: ${BasePackerCommandHandler.VALID_PLUGINS_SUBCOMMANDS.join(", ")}`);
        }
    }

    /** Same UI-only-pickList gap as pluginsSubCommand above, for task.json's `onError` (#339). */
    protected static readonly VALID_ON_ERROR_VALUES = ["default", "cleanup", "abort", "ask", "run-cleanup-provisioner"] as const;

    protected validateOnError(value: string): void {
        if (!(BasePackerCommandHandler.VALID_ON_ERROR_VALUES as readonly string[]).includes(value)) {
            throw new Error(`Unrecognized onError value '${value}' for input 'onError'. Valid values: ${BasePackerCommandHandler.VALID_ON_ERROR_VALUES.join(", ")}`);
        }
    }

    protected createAuthCommand(commandName: string): PackerAuthorizationCommandInitializer {
        const serviceConnection = this.serviceInputName ? (tasks.getInput(this.serviceInputName, false) || '') : '';
        return new PackerAuthorizationCommandInitializer(
            commandName,
            this.getWorkingDirectory(),
            serviceConnection
        );
    }

    protected createBaseCommand(commandName: string): PackerBaseCommandInitializer {
        return new PackerBaseCommandInitializer(
            commandName,
            this.getWorkingDirectory()
        );
    }

    /**
     * Applies the operator-supplied `environmentVariables` passthrough under the
     * policy in environment-variable-policy.ts (#113).
     *
     * Stays a protected METHOD rather than becoming a direct call: PassthroughEnv-
     * ClassificationL0 invokes it reflectively as
     * `(handler as any).applyEnvironmentVariables()`, and PrototypeSafeLookupClassL0's
     * ProbeHandler OVERRIDES it to a no-op. Both break if it stops being an
     * overridable member.
     */
    protected applyEnvironmentVariables(): void {
        applyPassthroughEnvironmentVariables();
    }

    /**
     * `-var name=value` entries a provider handler needs Packer to receive as
     * COMMAND-LINE variables rather than `PKR_VAR_*` environment variables.
     *
     * The three input channels are not equivalent, and only this one fails
     * closed. Verified against packer 1.14.1 and upstream
     * hcl2template/types.variables.go's collectInputVariableValues():
     *
     *   PKR_VAR_<name>  a variable the template does not declare is SILENTLY
     *                   skipped -- "let's skip it !", continue. Exit 0.
     *   -var-file=      at most a DiagWarning, and only when
     *                   WarnOnUndeclaredVar is set; otherwise continue. Exit 0.
     *   -var name=      hcl.DiagError, "Undefined -var variable". Exit 1.
     *
     * A provider whose credentials reach Packer only through an HCL field --
     * OCI WIF, whose synthetic config file must arrive as `access_cfg_file`
     * because packer-plugin-oracle reads no OCI_CLI_* variable -- therefore
     * cannot use the environment: a template missing the declaration would
     * silently ignore the credential and fall through to whatever ambient
     * config the agent has. Emitting `-var` makes Packer's own parser refuse
     * the run instead. Reproduce with:
     *
     *   packer validate -var undeclared=1 <template>   # exit 1
     *   PKR_VAR_undeclared=1 packer validate <template> # exit 0
     *
     * Values are LITERALS, not HCL expressions, for a `type = string` (or
     * untyped) variable -- expressionFromVariableDefinition wraps them in a
     * LiteralValueExpr -- so a Windows path's backslashes and a `${...}`
     * sequence are both inert. Only list/map/object-typed variables are parsed.
     *
     * Populated by a handler's handleProvider() and drained by
     * applyProviderVarArgs() below, which every command that authenticates
     * calls after handleProvider() but before the template path.
     */
    protected providerVarArgs: string[] = [];

    private readonly hcpRegistry = new HcpRegistryCredentials((prefix, ext, content) => this.writeTrackedSecretFile(prefix, ext, content));

    /**
     * Emits the provider's `-var` entries. Must run AFTER handleProvider()
     * (which fills the array) and BEFORE the template path: Go's flag package
     * stops parsing at the first non-flag argument, so a `-var` placed after
     * the template is read as a positional argument and silently ignored.
     */
    protected applyProviderVarArgs(tool: ToolRunner): void {
        for (const entry of this.providerVarArgs) {
            tool.arg('-var');
            tool.arg(entry);
        }
    }

    /**
     * Signs in to HCP and to the provider, and adds what the provider passes on the command
     * line. HCP first, because a provider may run `packer inspect`, which reads HCP data
     * sources. Call it before adding the template path: see applyProviderVarArgs().
     */
    private async authenticate(tool: ToolRunner, command: PackerAuthorizationCommandInitializer): Promise<void> {
        await this.hcpRegistry.apply();
        await this.handleProvider(command);
        this.applyProviderVarArgs(tool);
    }

    /** Adds `-var-file=` tokens (secure file + variableFiles) and `-var key=value` tokens. */
    protected async applyVarArgs(tool: ToolRunner, workingDirectory: string): Promise<void> {
        // Recorded before the download, so that a failure part-way through still
        // deletes the decrypted file (#577).
        this.tempSecretFiles.setSecureFileId(tasks.getInput("secureVarsFile", false) || null);
        const secure = await getSecureVarFileArgs();
        if (secure) {
            tool.arg(secure.varFileArg);
        }

        const variableFiles = tasks.getInput("variableFiles", false);
        if (variableFiles) {
            for (const line of variableFiles.split('\n')) {
                const trimmed = line.trim();
                if (!trimmed) continue;
                const resolved = path.resolve(workingDirectory, trimmed);
                if (!isWithinWorkingDirectory(resolved, workingDirectory)) {
                    throw new Error(`variableFiles entry '${trimmed}' resolves outside the working directory (${resolved}). Use a path within workingDirectory.`);
                }
                tool.arg(`-var-file=${trimmed}`);
            }
        }

        const packerVariables = readUrlInput("packerVariables", false);
        if (packerVariables) {
            for (const line of packerVariables.split('\n')) {
                const trimmed = line.trim();
                if (trimmed && !trimmed.startsWith('#')) {
                    tool.arg('-var');
                    tool.arg(trimmed);
                }
            }
        }
    }

    protected applyCommandOptions(tool: ToolRunner): void {
        const commandOptions = readUrlInput("commandOptions");
        if (commandOptions) tool.line(commandOptions);
    }

    /**
     * Runs `tool` while buffering its stdout, and RETURNS the exit code instead of
     * rejecting on it.
     *
     * `ignoreReturnCode` is forced here rather than left to callers (#203):
     * task-lib's ToolRunner rejects the promise on any non-zero exit unless it is
     * set, which would throw away the very stdout this method exists to capture.
     * `packer fix` prints the fixed template and then exits non-zero merely
     * because its own default post-fix `-validate` check still fails -- a common,
     * non-catastrophic outcome, since fix does not resolve every deprecation. The
     * equivalent raw CLI usage (`packer fix template.json > fixed.json`) keeps the
     * output regardless of exit status, and fixOutputFile exists to replace that
     * workflow. Callers get the code and remain responsible for failing the task.
     */
    protected async execWithStdoutCapture(tool: ToolRunner, options: IExecOptions): Promise<{ code: number; stdout: string }> {
        let stdout = '';
        tool.on('stdout', (data: string | Buffer) => {
            stdout += data.toString();
        });
        const code = await tool.execAsync(<IExecOptions>{ ...options, ignoreReturnCode: true });
        return { code, stdout };
    }

    /**
     * The template the credential checks look at. Undefined means the `templatePath`
     * input; null means it could not be determined. Only `custom` sets it, because
     * that command ignores `templatePath` (#578).
     */
    private credentialTemplate: string | null | undefined;

    /** False only when the template was read and does not refer to `var.<variableName>`. */
    protected templateMayReferTo(variableName: string): boolean {
        const target = this.credentialTemplate === undefined ? this.getTemplatePath() : this.credentialTemplate;
        return target === null || templateRefersToVariable(target, this.getWorkingDirectory(), variableName) !== false;
    }

    /**
     * Refuses the run when the template does not DECLARE the variable a credential
     * is about to be injected into (#332).
     *
     * Packer silently ignores a PKR_VAR_ naming a variable the template never
     * declared -- exit 0, no diagnostic, not even on `validate` where
     * undeclared-variable warnings are otherwise on by default. For Azure that is a
     * fail-OPEN: packer-plugin-azure's UseMSI() (builder/azure/common/client/
     * config.go:233) returns true whenever client_secret, client_jwt,
     * client_cert_path, tenant_id and the OIDC fields are ALL empty, so a dropped
     * assertion doesn't fail the build -- it silently authenticates as the agent
     * VM's managed identity instead of the service connection.
     *
     * `packer inspect` answers "is it declared?" without touching any variable
     * precedence tier, needs no flag (`-warn-on-undeclared-var` does not cover
     * PKR_VAR_ at all, and does not exist before packer 1.8.5), writes nothing to
     * disk, and puts no secret in argv. It exits 0 even with required plugins
     * uninstalled, so it needs no `packer init`.
     *
     * Two deliberate properties:
     *
     * 1. THE CHILD ENV IS SCRUBBED OF PKR_VAR_*. `packer inspect` ECHOES resolved
     *    values (measured: `var.arm_client_id: "<value>"`), so an inherited
     *    PKR_VAR_arm_client_secret on a self-hosted agent would be printed into the
     *    build log BY THIS PROBE. Stripping them means the probe cannot disclose a
     *    secret it did not create. Callers must also run it BEFORE injecting.
     *
     * 2. ONLY A DEFINITE ANSWER FAILS. exit 0 with the variable absent is a real
     *    "not declared" and fails closed. A non-zero exit means inspect could not
     *    read the template at all (a syntax error, a path it cannot resolve)
     *    -- that is "could not determine", and warning is the honest
     *    response. Failing there would break working pipelines over a probe, and
     *    the threat being addressed is operator misconfiguration: the template
     *    author IS the operator, so this is not an attacker-controlled input.
     *
     * A legacy JSON template is different again: inspect reads it and exits 0, but such
     * a template never sees PKR_VAR_ as a variable. It has to read the environment
     * itself with the `env` function, so that is what is looked for (#578).
     */
    protected async assertTemplateDeclaresVariable(variableName: string, credentialDescription: string): Promise<void> {
        const templatePath = this.credentialTemplate === undefined ? this.getTemplatePath() : this.credentialTemplate;
        if (templatePath === null) {
            tasks.warning(`Could not tell which template the 'custom' command uses, so it was not possible to confirm that it declares 'variable "${variableName}"'. If it does not, Packer will silently ignore the ${credentialDescription} and the build may authenticate as an unintended identity. Put the template path last in commandOptions to have it checked.`);
            return;
        }
        const tool = this.packerToolHandler.createToolRunner();
        tool.arg('inspect');
        tool.arg(templatePath);

        // Null-prototype: the keys here are environment variable NAMES, which are
        // operator- and agent-influenceable, and they are written with a computed
        // key (#884's prototype-safe-lookup class). On a plain object literal an
        // env var literally named `__proto__` is silently discarded rather than
        // passed through -- `obj['__proto__'] = <string>` creates no own property --
        // so this is a correctness bug as well as the defect class.
        const scrubbedEnv: { [key: string]: string } = Object.create(null);
        for (const [key, value] of Object.entries(process.env)) {
            if (value !== undefined && !key.startsWith('PKR_VAR_')) {
                scrubbedEnv[key] = value;
            }
        }

        const { code, stdout } = await this.execWithStdoutCapture(tool, <IExecOptions>{
            cwd: this.getWorkingDirectory() || undefined,
            env: scrubbedEnv,
            silent: true,
            failOnStdErr: false,
        });

        if (code !== 0) {
            tasks.warning(`Could not read variable declarations from '${templatePath}' (packer inspect exited ${code}), so it was not possible to confirm the template declares 'variable "${variableName}"'. If it does not, Packer will silently ignore the ${credentialDescription} and the build may authenticate as an unintended identity.`);
            return;
        }

        if (/^Packer Inspect: JSON mode/m.test(stdout)) {
            const readsIt = fileContains(templatePath, this.getWorkingDirectory(), `PKR_VAR_${variableName}`);
            if (readsIt === false) {
                throw new Error(`The legacy JSON template at '${templatePath}' never reads PKR_VAR_${variableName}, so Packer would discard the ${credentialDescription} this task injects and the build could authenticate as the agent's own identity instead of the service connection. Read it through a user variable, "${variableName}": "{{env \`PKR_VAR_${variableName}\`}}", and use that in the builder, or convert the template with the hcl2_upgrade command.`);
            }
            return;
        }

        // `> input-variables:` lines are `var.<name>: "<value>"`. Match the name
        // only -- the value is deliberately never read or logged here.
        const declared = new Set<string>();
        for (const line of stdout.split('\n')) {
            const match = /^var\.([A-Za-z0-9_-]+):/.exec(line.trim());
            if (match && match[1]) {
                declared.add(match[1]);
            }
        }

        if (!declared.has(variableName)) {
            throw new Error(
                `The template at '${templatePath}' does not declare 'variable "${variableName}"', so Packer would silently discard the ${credentialDescription} this task injects and the build could authenticate as the agent's own identity instead of the service connection. Add it to the template and wire it into the source block:\n\n` +
                `  variable "${variableName}" {\n    type      = string\n    default   = ""\n    sensitive = true\n  }\n`,
            );
        }

        // Declared but never used is the same fall-through by another route. A warning,
        // not a refusal: this is a text scan, so it can only say that no reference exists.
        if (templateRefersToVariable(templatePath, this.getWorkingDirectory(), variableName) === false) {
            tasks.warning(`The template at '${templatePath}' declares 'variable "${variableName}"' but never refers to var.${variableName}, so the ${credentialDescription} this task injects is not used and the build may authenticate as the agent's own identity instead of the service connection. Wire it into the source block.`);
        }
    }

    /**
     * Writes `content` to a uniquely-named 0600 temp file (`<prefix>-<uuid>.<ext>`),
     * tracks it for cleanup, and returns the path. Centralizes the temp-secret
     * convention shared by the AWS/GCP/OCI handlers.
     *
     * Delegates to TempSecretFileManager (#113); kept as a method because six
     * provider-handler call sites invoke it as `this.writeTrackedSecretFile(...)`.
     */
    protected writeTrackedSecretFile(prefix: string, ext: string, content: string): string {
        return this.tempSecretFiles.writeTracked(prefix, ext, content);
    }

    /**
     * Requests an ADO OIDC token for `serviceConnection`, masks it, and writes it
     * to a tracked `.jwt` temp file (the shared AWS/GCP Workload Identity Federation
     * idiom). Returns the token file path.
     */
    protected async writeOidcTokenFile(serviceConnection: string, prefix: string): Promise<string> {
        const oidcToken = await generateIdToken(serviceConnection);
        tasks.setSecret(oidcToken);
        return this.writeTrackedSecretFile(prefix, 'jwt', oidcToken);
    }

    /**
     * Scrubs and removes every tracked credential temp file, then the downloaded
     * secure var file. Delegates to TempSecretFileManager (#113).
     *
     * Stays PUBLIC and stays on the handler: ParentCommandHandler calls it in its
     * finally block and again from emergencyCleanup() on SIGTERM/SIGINT/
     * uncaughtException, and five suites call it on a handler instance.
     */
    public cleanupTempFiles(): void {
        // First: it stops the token renewal, which writes a file.
        this.hcpRegistry.cleanup();
        this.tempSecretFiles.cleanup();
    }

    /** See IPackerToolHandler.interruptRunning. */
    public interruptRunningCommand(): Promise<void> | undefined {
        return this.packerToolHandler.interruptRunning();
    }

    // --- Dispatch ---

    public async executeCommand(command: string): Promise<number> {
        this.applyEnvironmentVariables();

        // A Map, not an object literal: `command` is a task input, and an object
        // literal keyed by it resolves `constructor` to Object -- truthy, callable,
        // and therefore straight past the not-found guard below.
        const commands = new Map<string, () => Promise<number>>([
            ['init', () => this.init()],
            ['validate', () => this.validate()],
            ['build', () => this.build()],
            ['fmt', () => this.fmt()],
            ['inspect', () => this.inspect()],
            ['console', () => this.console()],
            ['fix', () => this.fix()],
            ['hcl2_upgrade', () => this.hcl2Upgrade()],
            ['plugins', () => this.plugins()],
            ['version', () => this.version()],
            ['custom', () => this.custom()],
            ['hcp_promote', () => this.hcpPromote()],
        ]);
        const fn = commands.get(command);
        if (!fn) {
            throw new Error(`Invalid command: ${command}. Valid: ${[...commands.keys()].join(', ')}`);
        }
        return fn();
    }

    /**
     * The GitHub token for `PACKER_GITHUB_API_TOKEN`, from a GitHub service
     * connection when one is named, otherwise from the plain `githubToken` input
     * (#142).
     *
     * The connection is preferred because the credential then lives in the
     * organization's service-connection store and is rotated there, rather than
     * sitting in the pipeline definition where the plain input puts it.
     *
     * Reading it takes two parameter spellings because GitHub connections carry
     * different auth schemes: a PAT connection exposes `accessToken`, while the
     * OAuth and GitHub App (`InstallationToken`) schemes expose `AccessToken`.
     * Checking only one silently yields nothing for the other, which would look
     * exactly like "no token configured" and fall back to an unauthenticated
     * download.
     *
     * Fails closed when a connection IS named but no token can be read from it:
     * that is a misconfiguration, and silently continuing would produce
     * rate-limited plugin downloads that are hard to trace back to the
     * connection. An absent connection is not an error -- the input is optional
     * and the plain field, or neither, is a valid configuration.
     */
    private resolveGithubToken(): string | undefined {
        const connection = tasks.getInput("githubServiceConnection", false);
        if (!connection) {
            return readSecretInput("githubToken", false) || undefined;
        }
        // @credential-exempt: the fail-closed check is on the DISJUNCTION of the two
        // reads, not on either one. Each spelling is legitimately optional -- a PAT
        // connection has no `AccessToken` and an OAuth one has no `accessToken` --
        // so an optional=false read would abort a correctly-configured connection.
        // The throw below fires when NEITHER yields a token, which is the real
        // fail-closed condition; the auth-parity-matrix gate judges each accessor
        // individually and cannot see a guard spanning two of them.
        for (const parameter of ["accessToken", "AccessToken"]) {
            const token = tasks.getEndpointAuthorizationParameter(connection, parameter, true);
            if (token) {
                // Vaulted endpoint parameters are already masked by the agent, but
                // this value is about to become an environment variable read by a
                // child process, so register it here too rather than assume.
                tasks.setSecret(token);
                return token;
            }
        }
        throw new Error(`The GitHub service connection '${connection}' did not supply an access token. Remove the connection to use the 'GitHub API token' field instead, or reconfigure the connection.`);
    }

    /** Avoids GitHub API rate limits for the commands that download plugins. */
    private exportGithubToken(): void {
        const githubToken = this.resolveGithubToken();
        if (githubToken) {
            EnvironmentVariableHelper.setEnvironmentVariable("PACKER_GITHUB_API_TOKEN", githubToken, true, true);
        }
    }

    // --- Command implementations ---

    public async init(): Promise<number> {
        const command = this.createBaseCommand("init");
        const tool = this.packerToolHandler.createToolRunner(command);

        if (tasks.getBoolInput("upgradePlugins", false)) {
            tool.arg('-upgrade');
        }

        this.exportGithubToken();

        this.applyCommandOptions(tool);
        tool.arg(this.getTemplatePath());

        return tool.execAsync(<IExecOptions>{ cwd: command.workingDirectory });
    }

    public async validate(): Promise<number> {
        const command = this.createAuthCommand("validate");
        const tool = this.packerToolHandler.createToolRunner(command);

        const syntaxOnly = tasks.getBoolInput("syntaxOnly", false);
        if (syntaxOnly) {
            tool.arg('-syntax-only');
        }
        // Also for a syntax check, which includes the variable files.
        await this.applyVarArgs(tool, command.workingDirectory);
        this.applyCommandOptions(tool);

        // A syntax check starts no plugin and evaluates nothing, so it gets no credentials.
        if (!syntaxOnly) await this.authenticate(tool, command);
        tool.arg(this.getTemplatePath());

        return tool.execAsync(<IExecOptions>{ cwd: command.workingDirectory });
    }

    public async build(): Promise<number> {
        const command = this.createAuthCommand("build");
        const tool = this.packerToolHandler.createToolRunner(command);

        const only = tasks.getInput("onlyBuilds", false);
        if (only) tool.arg(`-only=${only}`);

        const except = tasks.getInput("exceptBuilds", false);
        if (except) tool.arg(`-except=${except}`);

        const parallelBuilds = tasks.getInput("parallelBuilds", false);
        if (parallelBuilds) {
            // Not parseInt(), which reads '1.5' as 1 and '2x' as 2.
            if (!/^[1-9][0-9]*$/.test(parallelBuilds)) {
                throw new Error(`Invalid parallelBuilds value '${parallelBuilds}': must be a positive integer`);
            }
            tool.arg(`-parallel-builds=${parallelBuilds}`);
        }

        const onError = tasks.getInput("onError", false);
        if (onError && onError !== 'default') {
            this.validateOnError(onError);
            tool.arg(`-on-error=${onError}`);
        }

        if (tasks.getBoolInput("force", false)) {
            tool.arg('-force');
        }

        if (tasks.getBoolInput("disableColor", false)) {
            tool.arg('-color=false');
        }

        await this.applyVarArgs(tool, command.workingDirectory);
        this.applyCommandOptions(tool);

        await this.authenticate(tool, command);
        tool.arg(this.getTemplatePath());

        // #202: the manifest post-processor writes artifact_id entries as each
        // builder finishes, so a multi-builder template that fails on ONE builder
        // still leaves a manifest on disk naming the artifacts the others already
        // created. With the default ignoreReturnCode:false the await below would
        // reject and setBuildOutputs() would never run, hiding exactly the ids a
        // cleanup/deregistration step needs to remove those orphans. Capture the
        // code, publish the outputs, and only then fail.
        //
        // #572: the same file may predate this build, so note what is there first.
        const manifestBefore = captureManifestState(this.getWorkingDirectory());
        const hcpOutput = new HcpBuildOutput();
        tool.on('stdout', (data: string | Buffer) => hcpOutput.write(data));
        const code = await tool.execAsync(<IExecOptions>{ cwd: command.workingDirectory, ignoreReturnCode: true });
        setBuildOutputs(this.getWorkingDirectory(), manifestBefore);
        hcpOutput.publish();
        if (code !== 0) {
            throw new Error(`packer build failed with exit code ${code}.`);
        }
        return code;
    }

    public async fmt(): Promise<number> {
        const command = this.createBaseCommand("fmt");
        const tool = this.packerToolHandler.createToolRunner(command);

        // Defaults to check mode: a formatting diff fails the task. Packer never writes
        // under -check, so fmtWrite has to leave it out to do anything (#580).
        const write = tasks.getBoolInput("fmtWrite", false);
        const showDiff = this.getBoolInputDefaultTrue("fmtCheck");
        const check = showDiff && !write;
        if (check) tool.arg('-check');
        if (showDiff) tool.arg('-diff');
        // Packer writes unless told not to, or told to check.
        if (write) tool.arg('-write=true');
        else if (!check) tool.arg('-write=false');
        if (tasks.getBoolInput("fmtRecursive", false)) {
            tool.arg('-recursive');
        }
        this.applyCommandOptions(tool);
        tool.arg(this.getTemplatePath());

        const code = await tool.execAsync(<IExecOptions>{ cwd: command.workingDirectory, ignoreReturnCode: true });
        if (check && code === 3) {
            throw new Error("Some files are not formatted; the differences are in the log above. Run 'packer fmt' and commit the result, or set fmtWrite to true to format them in place.");
        }
        if (code !== 0) {
            throw new Error(`packer fmt failed with exit code ${code}.`);
        }
        return code;
    }

    public async inspect(): Promise<number> {
        const command = this.createBaseCommand("inspect");
        const tool = this.packerToolHandler.createToolRunner(command);

        // Inspect runs data sources, including the HCP Packer ones, and hides their errors.
        await this.hcpRegistry.apply();
        this.applyCommandOptions(tool);
        tool.arg(this.getTemplatePath());

        return tool.execAsync(<IExecOptions>{ cwd: command.workingDirectory });
    }

    /** Not a Packer command: it calls the HCP API and needs no Packer on the agent. */
    public async hcpPromote(): Promise<number> {
        await assignVersionToChannel();
        return 0;
    }

    public async console(): Promise<number> {
        const command = this.createAuthCommand("console");
        const tool = this.packerToolHandler.createToolRunner(command);

        this.applyCommandOptions(tool);

        await this.authenticate(tool, command);
        tool.arg(this.getTemplatePath());

        // Non-interactive: feed the expression on stdin so the console evaluates and exits.
        // Free-form HCL fed to packer console: read through the silent reader so a
        // credential in it is registered before task-lib's debug line (#1105).
        const expression = readUrlInput("consoleExpression", false) || '';
        return tool.execAsync(<IExecOptions>{
            cwd: command.workingDirectory,
            input: Buffer.from(expression ? `${expression}\n` : '')
        });
    }

    public async fix(): Promise<number> {
        const command = this.createBaseCommand("fix");
        const tool = this.packerToolHandler.createToolRunner(command);

        if (!this.getBoolInputDefaultTrue("fixValidate")) {
            tool.arg('-validate=false');
        }
        this.applyCommandOptions(tool);
        tool.arg(this.getTemplatePath());

        const outputFile = tasks.getInput("fixOutputFile", false);
        if (outputFile) {
            const resolved = path.resolve(command.workingDirectory, outputFile);
            if (!isWithinWorkingDirectory(resolved, command.workingDirectory)) {
                throw new Error(`fixOutputFile '${outputFile}' resolves outside the working directory (${resolved}). Use a path within workingDirectory.`);
            }
            // execWithStdoutCapture forces ignoreReturnCode, so a non-zero exit
            // resolves here with the fixed template still buffered (#203) instead
            // of rejecting and discarding it.
            const result = await this.execWithStdoutCapture(tool, { cwd: command.workingDirectory });
            // Re-validate immediately before writing (TOCTOU guard, #110): packer
            // fix's run is an arbitrarily long window during which a symlink could
            // be planted at `resolved`, which the lexical write below cannot
            // itself detect.
            if (!isWithinWorkingDirectory(resolved, command.workingDirectory)) {
                throw new Error(`fixOutputFile '${outputFile}' resolves outside the working directory (${resolved}) after packer fix ran. Refusing to write.`);
            }
            // Packer also prints its errors to stdout, so after a failure only output
            // that is itself a template may replace the file (#580).
            if (result.stdout && (result.code === 0 || isJsonTemplate(result.stdout))) {
                replaceFile(resolved, result.stdout, command.workingDirectory);
                const safeFixFilePath = sanitizeOutputVariableValue(resolved);
                if (safeFixFilePath) {
                    tasks.setVariable('fixFilePath', safeFixFilePath, false, true);
                } else {
                    tasks.warning(`fixFilePath '${resolved}' failed output-variable validation (length/printable-ASCII); skipping fixFilePath output variable.`);
                }
            }
            // The write happens first so the fixed template survives; the task
            // still fails on a non-zero code, exactly as it did before #203.
            if (result.code !== 0) {
                throw new Error(`packer fix failed with exit code ${result.code}.`);
            }
            return result.code;
        }

        return tool.execAsync(<IExecOptions>{ cwd: command.workingDirectory });
    }

    public async hcl2Upgrade(): Promise<number> {
        const command = this.createBaseCommand("hcl2_upgrade");
        const tool = this.packerToolHandler.createToolRunner(command);

        const templatePath = this.getTemplatePath();
        const outputFile = tasks.getInput("hclOutputFile", false);
        // Without -output-file, Packer writes next to the template (`packer hcl2_upgrade -h`).
        const target = outputFile || `${templatePath}.pkr.hcl`;
        // Same containment guard as fixOutputFile/manifestFile (#100): packer resolves a
        // relative path against its cwd (workingDirectory), so validate before running it;
        // the CLI arg itself stays relative. A template may itself be outside the working
        // directory. Then the default output file may be too, but only in the same folder:
        // a symlink there must not take the write elsewhere.
        const resolved = path.resolve(command.workingDirectory, target);
        const isContained = () => isWithinWorkingDirectory(resolved, command.workingDirectory)
            || (!outputFile && isWithinWorkingDirectory(resolved, path.dirname(resolved)));
        const subject = outputFile ? `hclOutputFile '${outputFile}'` : `The output file '${target}'`;
        if (!isContained()) {
            throw new Error(`${subject} resolves outside the working directory (${resolved}). Use a path within workingDirectory.`);
        }
        if (outputFile) tool.arg(`-output-file=${outputFile}`);
        if (tasks.getBoolInput("withAnnotations", false)) tool.arg('-with-annotations');

        this.applyCommandOptions(tool);
        tool.arg(templatePath);

        const code = await tool.execAsync(<IExecOptions>{ cwd: command.workingDirectory });

        // Re-validate after packer writes the file (TOCTOU guard, #339, mirroring
        // fix()'s own post-exec re-check above): hcl2_upgrade's run is an
        // arbitrarily long window during which a symlink could be planted at
        // `resolved`, which the pre-exec check above cannot
        // itself detect. There is no write of our own to withhold here -- packer
        // has already written the file by the time execAsync resolves -- so this
        // fails the task to surface the escape rather than silently succeeding.
        if (!isContained()) {
            throw new Error(`${subject} resolves outside the working directory (${resolved}) after packer hcl2_upgrade ran.`);
        }

        return code;
    }

    public async plugins(): Promise<number> {
        const subCommand = tasks.getInput("pluginsSubCommand", true)!;
        this.validatePluginsSubCommand(subCommand);
        const command = this.createBaseCommand(`plugins ${subCommand}`);
        const tool = this.packerToolHandler.createToolRunner(command);

        // Before the arguments, because Packer stops reading options at the first of them.
        // `plugins remove` has no options of its own and would take one for the plugin.
        if (subCommand !== 'remove') this.applyCommandOptions(tool);

        if (subCommand === 'install' || subCommand === 'remove') {
            tool.arg(assertPluginSource(readUrlInput("pluginSource", true)));
            const version = tasks.getInput("pluginVersion", false);
            if (version) tool.arg(assertPluginVersion(version));
        }
        // Installing downloads from the same rate-limited GitHub API as init (#580).
        if (subCommand === 'install') this.exportGithubToken();
        if (subCommand === 'remove') this.applyCommandOptions(tool);

        if (subCommand === 'required') {
            tool.arg(this.getTemplatePath());
        }

        return tool.execAsync(<IExecOptions>{ cwd: command.workingDirectory });
    }

    public async version(): Promise<number> {
        const command = this.createBaseCommand("version");
        const tool = this.packerToolHandler.createToolRunner(command);
        return tool.execAsync(<IExecOptions>{ cwd: command.workingDirectory });
    }

    public async custom(): Promise<number> {
        // A free-form argument string, like commandOptions (#1105 class sweep).
        const customCommand = readUrlInput("customCommand", true);
        const command = this.createAuthCommand(customCommand);
        const tool = this.packerToolHandler.createToolRunner(command);

        await this.applyVarArgs(tool, command.workingDirectory);

        // authenticate() runs BEFORE applyCommandOptions() here, unlike the
        // other commands: `custom` has no template-path argument of its own, so
        // an operator's template path (if any) arrives inside commandOptions via
        // tool.line(), and what the provider contributes must precede it.
        const target = lastArgument(`${customCommand} ${readUrlInput("commandOptions") || ''}`);
        this.credentialTemplate = target && fs.existsSync(path.resolve(command.workingDirectory || '.', target)) ? target : null;
        await this.authenticate(tool, command);

        this.applyCommandOptions(tool);

        return tool.execAsync(<IExecOptions>{ cwd: command.workingDirectory });
    }
}
