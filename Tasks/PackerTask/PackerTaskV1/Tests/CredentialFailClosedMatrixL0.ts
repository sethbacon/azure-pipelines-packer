import * as assert from 'assert';
import * as crypto from 'crypto';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import { execFileSync } from 'child_process';
import { sharedGate } from './shared-gate';
import tasks = require('azure-pipelines-task-lib/task');
import idTokenGeneratorModule = require('@4cloudguru/pipeline-task-ado');
import { PackerCommandHandlerAzureRM } from '../src/azure-packer-command-handler';
import { PackerCommandHandlerAWS } from '../src/aws-packer-command-handler';
import { PackerCommandHandlerGCP } from '../src/gcp-packer-command-handler';
import { PackerCommandHandlerOCI } from '../src/oci-packer-command-handler';
import { PackerCommandHandlerVSphere } from '../src/vsphere-packer-command-handler';
import { PackerCommandHandlerNone } from '../src/none-packer-command-handler';
import { BasePackerCommandHandler } from '../src/base-packer-command-handler';
import { PackerAuthorizationCommandInitializer } from '../src/packer-commands';
import { EnvironmentVariableHelper } from '@4cloudguru/pipeline-task-ado';
import { applyPassthroughEnvironmentVariables } from '../src/environment-variable-policy';

/**
 * THE CLASS TEST for the provider-auth fail-open defect class
 * (#97 / #187 / #194 / #199 / #44 / #197).
 *
 * Its rows ARE the cells of the (handler x auth-branch x required-field) matrix
 * that the `auth-parity-matrix` gate enumerates -- not the individual call
 * sites named in the issues. This repository no longer carries that gate: it is
 * the shared `auth-parity-matrix` composite action in 4cloudguru/shared-workflows,
 * which this job `uses:` by SHA before the suite runs, so the bytes asserted
 * below are the bytes the pin names. #97 reopened because its first fix hardened one
 * branch of one file and its test asserted that one branch; the sibling WIF
 * branch of the same file stayed fail-open and stayed green. A per-site test
 * that passes while its sibling is broken is worse than no test, so every
 * branch of every handler gets a row here, driven from one table.
 *
 * Each row is mutation-provable: invert the predicate of the guard the row
 * names and the row turns RED, because the row asserts the REJECTION, not the
 * happy path. The `complete` control row per handler proves the guards do not
 * simply reject everything.
 */
describe('credential fail-closed matrix (handler x auth-branch x required-field)', function () {
    this.timeout(20000);

    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- monkeypatch the shared task-lib module
    const t = tasks as any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const itg = idTokenGeneratorModule as any;

    const orig = {
        debug: t.debug,
        warning: t.warning,
        setSecret: t.setSecret,
        getInput: t.getInput,
        readUrlInput: (idTokenGeneratorModule as any).readUrlInput,
        readSecretInput: (idTokenGeneratorModule as any).readSecretInput,
        readEndpointUrl: (idTokenGeneratorModule as any).readEndpointUrl,
        getBoolInput: t.getBoolInput,
        getVariable: t.getVariable,
        getEndpointAuthorizationParameter: t.getEndpointAuthorizationParameter,
        getEndpointAuthorizationScheme: t.getEndpointAuthorizationScheme,
        getEndpointDataParameter: t.getEndpointDataParameter,
        getEndpointUrl: t.getEndpointUrl,
        generateIdToken: itg.generateIdToken,
        exchangeOidcForUpst: itg.exchangeOidcForUpst,
    };

    /** A real RSA key: the OCI/GCP handlers run normalizePem for real. */
    const { privateKey: REAL_PEM } = crypto.generateKeyPairSync('rsa', {
        modulusLength: 2048,
        publicKeyEncoding: { type: 'spki', format: 'pem' },
        privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    });

    interface Fixture {
        inputs?: Record<string, string>;
        bools?: Record<string, boolean>;
        vars?: Record<string, string>;
        auth?: Record<string, string>;
        data?: Record<string, string>;
        url?: string;
        scheme?: string;
        /** Pre-existing agent/passthrough environment for the neutralization rows. */
        env?: Record<string, string>;
        serviceConnection?: string;
    }

    let active: Fixture = {};
    const touchedEnv = new Set<string>();
    let tokensMinted = 0;

    function install(fixture: Fixture): void {
        active = fixture;
        t.debug = () => { /* silence */ };
        t.warning = () => { /* silence */ };
        t.setSecret = () => { /* no-op: masking is covered by its own tests */ };
        t.getInput = (name: string, required?: boolean) => {
            const v = fixture.inputs?.[name];
            if (required && !v) throw new Error(`Input required: ${name}`);
            return v;
        };
        // ociWifIdentityDomainUrl is read through the package's silent reader
        // (azure-pipelines-terraform#1105); route it through the same stub so the
        // matrix's inputs reach it.
        (idTokenGeneratorModule as any).readUrlInput = (name: string, required?: boolean) => t.getInput(name, required);
        (idTokenGeneratorModule as any).readSecretInput = (name: string, required?: boolean) => t.getInput(name, required);
        // the vSphere handler reads the connection URL through readEndpointUrl (#1105 class
        // sweep) -- delegate to this file's getEndpointUrl stub, optional flag and all.
        (idTokenGeneratorModule as any).readEndpointUrl = (id: string, optional?: boolean) => t.getEndpointUrl(id, optional);
        t.getBoolInput = (name: string) => fixture.bools?.[name] ?? false;
        t.getVariable = (name: string) => fixture.vars?.[name];
        t.getEndpointAuthorizationParameter = (_id: string, key: string, optional: boolean) => {
            const v = fixture.auth?.[key];
            if (!optional && !v) throw new Error(`LIB_EndpointAuthNotExist: ${key}`);
            return v;
        };
        t.getEndpointAuthorizationScheme = (_id: string, optional: boolean) => {
            const v = fixture.scheme;
            if (!optional && !v) throw new Error('LIB_EndpointAuthNotExist: scheme');
            return v;
        };
        t.getEndpointDataParameter = (_id: string, key: string, optional: boolean) => {
            const v = fixture.data?.[key];
            if (!optional && !v) throw new Error(`LIB_EndpointDataNotExist: ${key}`);
            return v;
        };
        t.getEndpointUrl = (_id: string, optional: boolean) => {
            const v = fixture.url;
            if (!optional && !v) throw new Error('LIB_EndpointNotExist');
            return v;
        };
        tokensMinted = 0;
        itg.generateIdToken = async () => { tokensMinted += 1; return 'mock-oidc-jwt-for-matrix'; };
        // The OCI WIF branch has a SECOND network hop. Stubbed for the same
        // reason as generateIdToken: this matrix is about the credential guards,
        // and an unstubbed exchange would make every OCI WIF row fail on a real
        // fetch rather than on the property under test.
        itg.exchangeOidcForUpst = async () => 'mock-upst-for-matrix';
        // The declaration pre-flight of the Azure and OCI API-key branches SPAWNS
        // `packer inspect` (#332, #391). Stubbed for the same reason as the two above: this matrix drives
        // handlers in-process to test credential guards, and a real subprocess
        // makes every Azure row depend on whether packer is installed and how fast
        // it answers -- which is exactly how these rows started timing out on the
        // Windows leg while passing on Linux. Resolving is correct: "the template
        // declares it" is the not-under-test path for a credential-guard row.
        templateProbeCalls = 0;
        BasePackerCommandHandler.prototype['assertTemplateDeclaresVariable'] =
            async function (): Promise<void> { templateProbeCalls += 1; };
        // Data parameters are ALSO provisioned through the real ENDPOINT_DATA_*
        // channel, not only through the getEndpointDataParameter stub above: a
        // SECRET data field is read by readSecretEndpointDataParameter straight from
        // process.env, because task-lib's accessor debug-logs the value at read time
        // and leaves it for the child to inherit (#185/#195, @4cloudguru/pipeline-task-ado).
        // Stubbing only the accessor would make the absent-credential rows below pass
        // against a channel production never uses. Same provisioning as
        // OciMultilinePemAuth.ts; the `without(..., 'data', k)` mutation drops the
        // field from BOTH channels, so each row stays red when its guard is inverted.
        if (fixture.serviceConnection) {
            for (const [k, v] of Object.entries(fixture.data ?? {})) {
                const name = `ENDPOINT_DATA_${fixture.serviceConnection}_${k.toUpperCase()}`;
                process.env[name] = v;
                touchedEnv.add(name);
            }
        }
        for (const [k, v] of Object.entries(fixture.env ?? {})) {
            process.env[k] = v;
            touchedEnv.add(k);
        }
    }

    afterEach(() => {
        Object.assign(t, {
            debug: orig.debug,
            warning: orig.warning,
            setSecret: orig.setSecret,
            getInput: orig.getInput,
            getBoolInput: orig.getBoolInput,
            getVariable: orig.getVariable,
            getEndpointAuthorizationParameter: orig.getEndpointAuthorizationParameter,
            getEndpointAuthorizationScheme: orig.getEndpointAuthorizationScheme,
            getEndpointDataParameter: orig.getEndpointDataParameter,
            getEndpointUrl: orig.getEndpointUrl,
        });
        (idTokenGeneratorModule as any).readUrlInput = orig.readUrlInput;
        (idTokenGeneratorModule as any).readSecretInput = orig.readSecretInput;
        (idTokenGeneratorModule as any).readEndpointUrl = orig.readEndpointUrl;
        itg.generateIdToken = orig.generateIdToken;
        itg.exchangeOidcForUpst = orig.exchangeOidcForUpst;
        EnvironmentVariableHelper.clearTrackedVariables();
        for (const k of touchedEnv) delete process.env[k];
        touchedEnv.clear();
        active = {};
    });

    // --- complete, valid fixtures: one per (handler, auth-branch) -------------

    const COMPLETE: Record<string, Fixture> = {
        'azure.WorkloadIdentityFederation': {
            serviceConnection: 'AzureRM',
            inputs: { environmentServiceNameAzureRM: 'AzureRM' },
            scheme: 'WorkloadIdentityFederation',
            auth: { serviceprincipalid: 'e7a1b2c3-0000-4444-8888-99990000aaaa', tenantid: '11112222-3333-4444-5555-666677778888' },
            data: { subscriptionid: 'aaaabbbb-cccc-dddd-eeee-ffff00001111' },
        },
        'azure.ServicePrincipal': {
            serviceConnection: 'AzureRM',
            inputs: { environmentServiceNameAzureRM: 'AzureRM' },
            scheme: 'ServicePrincipal',
            auth: {
                serviceprincipalid: 'e7a1b2c3-0000-4444-8888-99990000aaaa',
                serviceprincipalkey: 'sp-secret-value',
                tenantid: '11112222-3333-4444-5555-666677778888',
            },
            data: { subscriptionid: 'aaaabbbb-cccc-dddd-eeee-ffff00001111' },
        },
        'azure.ManagedServiceIdentity': {
            serviceConnection: 'AzureRM',
            inputs: { environmentServiceNameAzureRM: 'AzureRM' },
            scheme: 'ManagedServiceIdentity',
            data: { subscriptionid: 'aaaabbbb-cccc-dddd-eeee-ffff00001111' },
        },
        'aws.static': {
            serviceConnection: 'AWS',
            inputs: {},
            auth: { username: 'AKIAEXAMPLEKEYID', password: 'example-secret-access-key', region: 'us-east-1' },
        },
        'aws.WorkloadIdentityFederation': {
            serviceConnection: 'AWS',
            inputs: {
                environmentAuthSchemeAWS: 'WorkloadIdentityFederation',
                awsRoleArn: 'arn:aws:iam::123456789012:role/packer-builder',
                awsRegion: 'us-east-1',
            },
            vars: { 'System.TeamProject': 'Contoso Images', 'Build.BuildId': '4242' },
        },
        'gcp.static': {
            serviceConnection: 'GCP',
            inputs: {},
            auth: {
                Issuer: 'packer@example.iam.gserviceaccount.com',
                Audience: 'https://oauth2.googleapis.com/token',
                PrivateKey: REAL_PEM as string,
            },
        },
        'gcp.WorkloadIdentityFederation': {
            serviceConnection: 'GCP',
            inputs: {
                environmentAuthSchemeGCP: 'WorkloadIdentityFederation',
                gcpProjectNumber: '123456789012',
                gcpWorkloadIdentityPoolId: 'ado-pool',
                gcpWorkloadIdentityProviderId: 'ado-provider',
                gcpServiceAccountEmail: 'packer@example.iam.gserviceaccount.com',
            },
        },
        'oci.static': {
            serviceConnection: 'OCI',
            inputs: {},
            data: {
                privateKey: (REAL_PEM as string).replace(/\n/g, ' ').trim(),
                tenancy: 'ocid1.tenancy.oc1..aaaaaaaaexampletenancyocid',
                user: 'ocid1.user.oc1..aaaaaaaaexampleuserocid',
                region: 'us-ashburn-1',
                fingerprint: 'aa:bb:cc:dd:ee:ff:00:11:22:33:44:55:66:77:88:99',
            },
        },
        'oci.WorkloadIdentityFederation': {
            serviceConnection: 'OCI',
            inputs: {
                environmentAuthSchemeOCI: 'WorkloadIdentityFederation',
                ociWifTenancyOcid: 'ocid1.tenancy.oc1..aaaaaaaaexampletenancyocid',
                ociWifRegion: 'us-ashburn-1',
                ociWifIdentityDomainUrl:
                    'https://idcs-0123456789abcdef0123456789abcdef.identity.oraclecloud.com',
                ociWifClientId: 'example-client-id',
            },
        },
        'vsphere.static': {
            serviceConnection: 'vsphere',
            inputs: {},
            url: 'https://vcenter.example.com/',
            auth: { username: 'admin@vsphere.local', password: 'vcenter-password' },
        },
    };

    function clone(base: Fixture): Fixture {
        return JSON.parse(JSON.stringify(base)) as Fixture;
    }

    function makeHandler(handler: string): BasePackerCommandHandler {
        switch (handler) {
            case 'azure': return new PackerCommandHandlerAzureRM();
            case 'aws': return new PackerCommandHandlerAWS();
            case 'gcp': return new PackerCommandHandlerGCP();
            case 'oci': return new PackerCommandHandlerOCI();
            case 'vsphere': return new PackerCommandHandlerVSphere();
            case 'none': return new PackerCommandHandlerNone();
            default: throw new Error(`unknown handler ${handler}`);
        }
    }

    /** As run(), but returns the warnings instead of silencing them. */
    async function runCapturingWarnings(handler: string, fixture: Fixture): Promise<string[]> {
        const warnings: string[] = [];
        const impl = makeHandler(handler);
        install(fixture);
        t.warning = (message: string) => { warnings.push(message); };
        try {
            await impl.handleProvider(new PackerAuthorizationCommandInitializer('build', '', fixture.serviceConnection ?? ''));
        } finally {
            impl.cleanupTempFiles();
        }
        return warnings;
    }

    async function run(handler: string, fixture: Fixture): Promise<BasePackerCommandHandler> {
        const impl = makeHandler(handler);
        install(fixture);
        try {
            await impl.handleProvider(new PackerAuthorizationCommandInitializer('build', '', fixture.serviceConnection ?? ''));
        } finally {
            impl.cleanupTempFiles();
        }
        return impl;
    }

    /** Removes one field from a complete fixture -- the "absent credential" mutation. */
    function without(base: string, bucket: 'inputs' | 'auth' | 'data' | 'url' | 'scheme' | 'serviceConnection', key?: string): Fixture {
        const f = clone(COMPLETE[base]);
        if (bucket === 'url' || bucket === 'scheme' || bucket === 'serviceConnection') delete f[bucket];
        else delete (f[bucket] as Record<string, string>)?.[key!];
        return f;
    }

    /** Replaces one field with an HCL-expression-bearing value -- the "malformed" mutation. */
    function malformed(base: string, bucket: 'inputs' | 'auth' | 'data', key: string): Fixture {
        const f = clone(COMPLETE[base]);
        (f[bucket] as Record<string, string>)[key] = '${file("/etc/passwd")}';
        return f;
    }

    // --- ROWS: every required field of every branch must fail closed ----------

    interface Row {
        site: string;
        handler: string;
        fixture: () => Fixture;
    }

    const REJECT_ROWS: Row[] = [
        // packer#341: handleProvider previously ignored command.serviceProviderName
        // and re-read environmentServiceNameAzureRM directly via tasks.getInput, so
        // an empty service connection resolved through the SAME path every other
        // provider handler uses (the `command` argument this test drives) went
        // unchecked here specifically.
        { site: 'azure.ServicePrincipal.serviceConnection', handler: 'azure', fixture: () => without('azure.ServicePrincipal', 'serviceConnection') },
        // #97 -- the reopened cell and its siblings. The WIF branch is the one
        // whose guard was missing while ServicePrincipal's was present.
        { site: 'azure.WorkloadIdentityFederation.serviceprincipalid', handler: 'azure', fixture: () => without('azure.WorkloadIdentityFederation', 'auth', 'serviceprincipalid') },
        { site: 'azure.WorkloadIdentityFederation.tenantid', handler: 'azure', fixture: () => without('azure.WorkloadIdentityFederation', 'auth', 'tenantid') },
        { site: 'azure.ServicePrincipal.serviceprincipalid', handler: 'azure', fixture: () => without('azure.ServicePrincipal', 'auth', 'serviceprincipalid') },
        { site: 'azure.ServicePrincipal.serviceprincipalkey', handler: 'azure', fixture: () => without('azure.ServicePrincipal', 'auth', 'serviceprincipalkey') },
        { site: 'azure.ServicePrincipal.tenantid', handler: 'azure', fixture: () => without('azure.ServicePrincipal', 'auth', 'tenantid') },
        { site: 'azure.schemeResolution.authorizationScheme', handler: 'azure', fixture: () => without('azure.WorkloadIdentityFederation', 'scheme') },
        // #199 -- value validation, not just presence.
        { site: 'azure.WorkloadIdentityFederation.serviceprincipalid[malformed]', handler: 'azure', fixture: () => malformed('azure.WorkloadIdentityFederation', 'auth', 'serviceprincipalid') },
        { site: 'azure.handleProvider.subscriptionid[malformed]', handler: 'azure', fixture: () => malformed('azure.WorkloadIdentityFederation', 'data', 'subscriptionid') },
        { site: 'azure.ServicePrincipal.tenantid[malformed]', handler: 'azure', fixture: () => malformed('azure.ServicePrincipal', 'auth', 'tenantid') },

        { site: 'aws.static.username', handler: 'aws', fixture: () => without('aws.static', 'auth', 'username') },
        { site: 'aws.static.password', handler: 'aws', fixture: () => without('aws.static', 'auth', 'password') },
        { site: 'aws.static.username[malformed]', handler: 'aws', fixture: () => malformed('aws.static', 'auth', 'username') },
        { site: 'aws.static.region[malformed]', handler: 'aws', fixture: () => malformed('aws.static', 'auth', 'region') },
        { site: 'aws.static.serviceConnection', handler: 'aws', fixture: () => without('aws.static', 'serviceConnection') },
        { site: 'aws.WorkloadIdentityFederation.serviceConnection', handler: 'aws', fixture: () => without('aws.WorkloadIdentityFederation', 'serviceConnection') },
        { site: 'aws.WorkloadIdentityFederation.awsRoleArn', handler: 'aws', fixture: () => without('aws.WorkloadIdentityFederation', 'inputs', 'awsRoleArn') },
        { site: 'aws.WorkloadIdentityFederation.awsRegion', handler: 'aws', fixture: () => without('aws.WorkloadIdentityFederation', 'inputs', 'awsRegion') },
        { site: 'aws.WorkloadIdentityFederation.awsRoleArn[malformed]', handler: 'aws', fixture: () => malformed('aws.WorkloadIdentityFederation', 'inputs', 'awsRoleArn') },
        // #197 -- an explicit session name outside AWS's grammar must fail here,
        // not as an opaque STS rejection mid-build.
        {
            site: 'aws.WorkloadIdentityFederation.roleSessionName[malformed]', handler: 'aws', fixture: () => {
                const f = clone(COMPLETE['aws.WorkloadIdentityFederation']);
                f.inputs!.awsSessionName = 'not a valid session name!';
                return f;
            }
        },

        { site: 'gcp.static.serviceConnection', handler: 'gcp', fixture: () => without('gcp.static', 'serviceConnection') },
        { site: 'gcp.static.Issuer', handler: 'gcp', fixture: () => without('gcp.static', 'auth', 'Issuer') },
        { site: 'gcp.static.Audience', handler: 'gcp', fixture: () => without('gcp.static', 'auth', 'Audience') },
        { site: 'gcp.static.PrivateKey', handler: 'gcp', fixture: () => without('gcp.static', 'auth', 'PrivateKey') },
        {
            // The Audience becomes `token_uri` in the credentials file -- the URL the
            // Google SDK POSTs the signed assertion to. Terraform's GCP handler has
            // always constrained it; packer's had not (#199).
            site: 'gcp.static.Audience[foreign-origin]', handler: 'gcp', fixture: () => {
                const f = clone(COMPLETE['gcp.static']);
                f.auth!.Audience = 'https://attacker.example.com/token';
                return f;
            }
        },
        { site: 'gcp.WorkloadIdentityFederation.serviceConnection', handler: 'gcp', fixture: () => without('gcp.WorkloadIdentityFederation', 'serviceConnection') },
        { site: 'gcp.WorkloadIdentityFederation.gcpProjectNumber', handler: 'gcp', fixture: () => without('gcp.WorkloadIdentityFederation', 'inputs', 'gcpProjectNumber') },
        { site: 'gcp.WorkloadIdentityFederation.gcpServiceAccountEmail[malformed]', handler: 'gcp', fixture: () => malformed('gcp.WorkloadIdentityFederation', 'inputs', 'gcpServiceAccountEmail') },

        { site: 'oci.static.serviceConnection', handler: 'oci', fixture: () => without('oci.static', 'serviceConnection') },
        { site: 'oci.static.privateKey', handler: 'oci', fixture: () => without('oci.static', 'data', 'privateKey') },
        { site: 'oci.static.tenancy', handler: 'oci', fixture: () => without('oci.static', 'data', 'tenancy') },
        { site: 'oci.static.user', handler: 'oci', fixture: () => without('oci.static', 'data', 'user') },
        { site: 'oci.static.region', handler: 'oci', fixture: () => without('oci.static', 'data', 'region') },
        { site: 'oci.static.fingerprint', handler: 'oci', fixture: () => without('oci.static', 'data', 'fingerprint') },
        { site: 'oci.static.tenancy[malformed]', handler: 'oci', fixture: () => malformed('oci.static', 'data', 'tenancy') },
        { site: 'oci.WorkloadIdentityFederation.serviceConnection', handler: 'oci', fixture: () => without('oci.WorkloadIdentityFederation', 'serviceConnection') },
        { site: 'oci.WorkloadIdentityFederation.ociWifTenancyOcid', handler: 'oci', fixture: () => without('oci.WorkloadIdentityFederation', 'inputs', 'ociWifTenancyOcid') },
        { site: 'oci.WorkloadIdentityFederation.ociWifRegion', handler: 'oci', fixture: () => without('oci.WorkloadIdentityFederation', 'inputs', 'ociWifRegion') },
        { site: 'oci.WorkloadIdentityFederation.ociWifIdentityDomainUrl', handler: 'oci', fixture: () => without('oci.WorkloadIdentityFederation', 'inputs', 'ociWifIdentityDomainUrl') },
        { site: 'oci.WorkloadIdentityFederation.ociWifClientId', handler: 'oci', fixture: () => without('oci.WorkloadIdentityFederation', 'inputs', 'ociWifClientId') },
        { site: 'oci.WorkloadIdentityFederation.ociWifTenancyOcid[malformed]', handler: 'oci', fixture: () => malformed('oci.WorkloadIdentityFederation', 'inputs', 'ociWifTenancyOcid') },
        { site: 'oci.WorkloadIdentityFederation.ociWifIdentityDomainUrl[malformed]', handler: 'oci', fixture: () => malformed('oci.WorkloadIdentityFederation', 'inputs', 'ociWifIdentityDomainUrl') },

        { site: 'vsphere.static.serviceConnection', handler: 'vsphere', fixture: () => without('vsphere.static', 'serviceConnection') },
        { site: 'vsphere.static.url', handler: 'vsphere', fixture: () => without('vsphere.static', 'url') },
        { site: 'vsphere.static.username', handler: 'vsphere', fixture: () => without('vsphere.static', 'auth', 'username') },
        { site: 'vsphere.static.password', handler: 'vsphere', fixture: () => without('vsphere.static', 'auth', 'password') },
        { site: 'vsphere.static.username[malformed]', handler: 'vsphere', fixture: () => malformed('vsphere.static', 'auth', 'username') },
    ];

    for (const row of REJECT_ROWS) {
        it(`fails closed: ${row.site}`, async () => {
            await assert.rejects(
                () => run(row.handler, row.fixture()),
                `${row.site}: an absent or malformed credential field must fail the task, not degrade to ambient credentials`);
        });
    }

    let templateProbeCalls = 0;

    // --- ORDERING: cheap local checks run before the external probe -----------
    //
    // Both Azure branches pre-flight `packer inspect` to confirm the template
    // declares the variable the credential is injected into (#332). That probe
    // spawns a subprocess, so it must run AFTER the service-connection fields are
    // validated: an absent field should fail immediately, not wait on a process.
    //
    // This shipped wrong on the ServicePrincipal branch and CI could not see it.
    // The probe was placed before the field reads, and the only symptom was the
    // matrix timing out on the WINDOWS leg while passing on Linux -- a 20s hang,
    // not an assertion. Asserting the probe is never CALLED makes the ordering
    // observable on every platform instead of being a latent timing difference.
    for (const site of ['serviceprincipalkey', 'tenantid'] as const) {
        it(`runs no template probe when azure.ServicePrincipal.${site} is absent`, async () => {
            // The counter is maintained by install(), which run() calls ITSELF. A
            // stub assigned here instead would be overwritten by that call -- which
            // is exactly how the first version of this test passed under both
            // orderings and proved nothing.
            await assert.rejects(() => run('azure', without('azure.ServicePrincipal', 'auth', site)));
            assert.strictEqual(
                templateProbeCalls, 0,
                `a missing ${site} must fail before the template probe spawns a subprocess`);
        });
    }

    // The OCI API-key branch runs the same probe (#391).
    for (const site of ['privateKey', 'tenancy', 'user', 'region', 'fingerprint'] as const) {
        it(`runs no template probe when oci.static.${site} is absent`, async () => {
            await assert.rejects(() => run('oci', without('oci.static', 'data', site)));
            assert.strictEqual(templateProbeCalls, 0, `a missing ${site} must fail before the template probe spawns a subprocess`);
        });
    }

    it('probes the template before it injects anything: oci.static', async () => {
        await run('oci', clone(COMPLETE['oci.static']));
        assert.strictEqual(templateProbeCalls, 1);
    });

    // --- #577 / #578 ---------------------------------------------------------

    const INVALID_WIF_INPUTS: Array<[handler: string, input: string]> = [
        ['aws', 'awsRoleArn'], ['aws', 'awsRegion'], ['aws', 'awsSessionName'],
        ['gcp', 'gcpProjectNumber'], ['gcp', 'gcpWorkloadIdentityPoolId'],
        ['gcp', 'gcpWorkloadIdentityProviderId'], ['gcp', 'gcpServiceAccountEmail'],
        ['oci', 'ociWifTenancyOcid'], ['oci', 'ociWifRegion'], ['oci', 'ociWifClientId'],
    ];
    for (const [handler, input] of INVALID_WIF_INPUTS) {
        it(`requests no token when ${handler} input ${input} is invalid`, async () => {
            await assert.rejects(() => run(handler, malformed(`${handler}.WorkloadIdentityFederation`, 'inputs', input)));
            assert.strictEqual(tokensMinted, 0);
        });
    }

    it('takes the AWS WIF region from the connection when the input is blank', async () => {
        const fixture = without('aws.WorkloadIdentityFederation', 'inputs', 'awsRegion');
        fixture.auth = { region: 'eu-west-1' };
        await run('aws', fixture);
        assert.strictEqual(process.env['AWS_REGION'], 'eu-west-1');
    });

    for (const [email, accepted] of [
        ['123456789012-compute@developer.gserviceaccount.com', true],
        ['packer@my-project.example.com.iam.gserviceaccount.com', true],
        ['packer@example.iam.gserviceaccount.com/x', false],
        ['packer@my-project..iam.gserviceaccount.com', false],
        ['packer@developer.gserviceaccount.com', false],
        ['packer@example.iam.gserviceaccount.com.example.net', false],
    ] as Array<[string, boolean]>) {
        it(`${accepted ? 'accepts' : 'refuses'} the GCP service account ${email}`, async () => {
            const fixture = clone(COMPLETE['gcp.WorkloadIdentityFederation']);
            fixture.inputs!.gcpServiceAccountEmail = email;
            if (accepted) await run('gcp', fixture);
            else await assert.rejects(() => run('gcp', fixture), /GCP service account email/);
        });
    }

    for (const [username, accepted] of [
        ['CORP\\svc-packer', true], ['CORP\\\\svc-packer', false], ['\\svc-packer', false],
        ['CORP\\', false], ['CORP\\svc${x}', false], ['CORP\\svc"x', false],
    ] as Array<[string, boolean]>) {
        it(`${accepted ? 'accepts' : 'refuses'} the vSphere user name ${username}`, async () => {
            const fixture = clone(COMPLETE['vsphere.static']);
            fixture.auth!.username = username;
            if (!accepted) return assert.rejects(() => run('vsphere', fixture));
            await run('vsphere', fixture);
            assert.strictEqual(process.env['PKR_VAR_vsphere_user'], username);
        });
    }

    it('explains that an OCI key with a passphrase is not supported', async () => {
        const encrypted = (type: 'pkcs1' | 'pkcs8') => crypto.createPrivateKey(REAL_PEM as string)
            .export({ type, format: 'pem', cipher: 'aes-256-cbc', passphrase: 'pp' } as crypto.KeyExportOptions<'pem'>) as string;
        for (const type of ['pkcs1', 'pkcs8'] as const) {
            const fixture = clone(COMPLETE['oci.static']);
            fixture.data!.privateKey = encrypted(type);
            await assert.rejects(() => run('oci', fixture), /protected by a passphrase, which is not supported/, type);
        }
    });

    it('removes a stored OCI key from the environment on the WIF branch', async () => {
        const fixture = clone(COMPLETE['oci.WorkloadIdentityFederation']);
        fixture.data = { privateKey: 'legacy-key-material' };
        await run('oci', fixture);
        assert.strictEqual(process.env['ENDPOINT_DATA_OCI_PRIVATEKEY'], undefined);
    });

    it('removes a stored OCI key from the environment when the connection also has the new one, which is used', async () => {
        const fixture = clone(COMPLETE['oci.static']);
        fixture.auth = { ...fixture.auth, privateKey: REAL_PEM as string };
        fixture.data!.privateKey = 'legacy-key-material';
        await run('oci', fixture);
        assert.strictEqual(process.env['ENDPOINT_DATA_OCI_PRIVATEKEY'], undefined);
    });

    it('removes a stored OCI key before a command that does not sign in, and still uses it for one that does', async () => {
        const fixture = clone(COMPLETE['oci.static']);
        fixture.inputs = { ...fixture.inputs, environmentServiceNameOCI: 'OCI' };
        install(fixture);
        const impl = makeHandler('oci');
        const seen: (string | undefined)[] = [];
        for (const command of ['fmt', 'build'] as const) {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any -- replaces the command itself
            (impl as any)[command] = async () => { seen.push(process.env['ENDPOINT_DATA_OCI_PRIVATEKEY']); return 0; };
        }
        assert.ok(process.env['ENDPOINT_DATA_OCI_PRIVATEKEY'], 'the fixture must deliver the key the old way');
        await impl.executeCommand('fmt');
        await impl.executeCommand('build');
        assert.deepStrictEqual(seen, [undefined, undefined]);
        try {
            await impl.handleProvider(new PackerAuthorizationCommandInitializer('build', '', 'OCI'));
            assert.ok(fs.readFileSync(process.env['PKR_VAR_oci_key_file']!, 'utf8').includes('BEGIN PRIVATE KEY'));
        } finally {
            impl.cleanupTempFiles();
        }
    });

    it('warns when a template never uses the OCI session token', async () => {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oci-wif-'));
        try {
            const template = path.join(dir, 't.pkr.hcl');
            fs.writeFileSync(template, 'variable "oci_access_cfg_file" {}\nsource "oracle-oci" "a" {}\n');
            const fixture = clone(COMPLETE['oci.WorkloadIdentityFederation']);
            fixture.inputs!.templatePath = dir;
            const unused = await runCapturingWarnings('oci', fixture);
            assert.ok(unused.length === 1 && unused[0].includes('never refers to var.oci_access_cfg_file'), unused.join('\n'));
            fs.appendFileSync(template, 'locals { f = var.oci_access_cfg_file }\n');
            assert.deepStrictEqual(await runCapturingWarnings('oci', fixture), []);
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('uses a different access_cfg_file path under the agent temp directory for each run', async () => {
        const seen = new Set<string>();
        for (let i = 0; i < 2; i++) {
            const fixture = clone(COMPLETE['oci.static']);
            fixture.vars = { 'Agent.TempDirectory': fs.realpathSync(os.tmpdir()) };
            await run('oci', fixture);
            const pinned = process.env['PKR_VAR_oci_access_cfg_file']!;
            assert.strictEqual(path.dirname(pinned), fs.realpathSync(os.tmpdir()));
            seen.add(pinned);
        }
        assert.strictEqual(seen.size, 2);
    });

    for (const [environment, expected, warns] of [
        ['AzureCloud', 'Public', false], ['AzureUSGovernment', 'USGovernment', true],
        ['AzureChinaCloud', 'China', true], ['AzureStack', undefined, true], ['', undefined, false],
    ] as Array<[string, string | undefined, boolean]>) {
        it(`passes on the Azure cloud '${environment}'`, async () => {
            const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'azure-cloud-'));
            try {
                fs.writeFileSync(path.join(dir, 't.pkr.hcl'), 'source "azure-arm" "a" {}\n');
                for (const wired of [false, true]) {
                    if (wired) fs.appendFileSync(path.join(dir, 't.pkr.hcl'), 'locals { c = var.arm_cloud_environment_name }\n');
                    const fixture = clone(COMPLETE['azure.WorkloadIdentityFederation']);
                    fixture.data!.environment = environment;
                    fixture.inputs!.templatePath = dir;
                    EnvironmentVariableHelper.clearTrackedVariables();
                    const warnings: string[] = [];
                    const impl = makeHandler('azure');
                    install(fixture);
                    t.warning = (m: string) => { warnings.push(m); };
                    await impl.handleProvider(new PackerAuthorizationCommandInitializer('build', '', 'AzureRM'));
                    assert.strictEqual(process.env['PKR_VAR_arm_cloud_environment_name'], expected);
                    // Wiring the variable settles it, except for a cloud the plugin cannot name.
                    const expectWarning = warns && (!wired || expected === undefined);
                    assert.strictEqual(warnings.length, expectWarning ? 1 : 0, JSON.stringify(warnings));
                }
            } finally {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        });
    }

    // --- CONTROL ROWS: the guards must accept a complete configuration --------

    const ACCEPT_ROWS: Array<{ site: string; handler: string; fixture: () => Fixture }> = [
        { site: 'azure.WorkloadIdentityFederation.complete', handler: 'azure', fixture: () => clone(COMPLETE['azure.WorkloadIdentityFederation']) },
        { site: 'azure.ServicePrincipal.complete', handler: 'azure', fixture: () => clone(COMPLETE['azure.ServicePrincipal']) },
        { site: 'azure.ManagedServiceIdentity.complete', handler: 'azure', fixture: () => clone(COMPLETE['azure.ManagedServiceIdentity']) },
        { site: 'aws.static.complete', handler: 'aws', fixture: () => clone(COMPLETE['aws.static']) },
        // #194: awsRegion and the connection's `region` are BOTH legitimately
        // optional. This configuration is valid and must NOT abort in the
        // credential path -- the opposite direction from every row above, and the
        // reason the fail-closed guards are placed on identity fields only.
        { site: 'aws.static.region[absent-is-valid]', handler: 'aws', fixture: () => without('aws.static', 'auth', 'region') },
        { site: 'aws.WorkloadIdentityFederation.complete', handler: 'aws', fixture: () => clone(COMPLETE['aws.WorkloadIdentityFederation']) },
        { site: 'gcp.static.complete', handler: 'gcp', fixture: () => clone(COMPLETE['gcp.static']) },
        { site: 'gcp.WorkloadIdentityFederation.complete', handler: 'gcp', fixture: () => clone(COMPLETE['gcp.WorkloadIdentityFederation']) },
        { site: 'oci.static.complete', handler: 'oci', fixture: () => clone(COMPLETE['oci.static']) },
        { site: 'vsphere.static.complete', handler: 'vsphere', fixture: () => clone(COMPLETE['vsphere.static']) },
        // The one code-verified exemption in the matrix: local/hypervisor builders
        // authenticate to nothing, so this handler has no cell to guard.
        { site: 'none.handleProvider.no-credentials[exempt]', handler: 'none', fixture: () => ({}) },
    ];

    for (const row of ACCEPT_ROWS) {
        it(`accepts a complete configuration: ${row.site}`, async () => {
            await run(row.handler, row.fixture());
        });
    }

    // --- NEUTRALIZATION ROWS (#187) ------------------------------------------
    // Setting the right credentials is not enough when a competing variable
    // out-ranks them in the provider SDK's own resolution order.

    const NEUTRALIZE_ROWS: Array<{ site: string; handler: string; base: string; competing: string[] }> = [
        {
            site: 'aws.WorkloadIdentityFederation.competing-credential-env', handler: 'aws', base: 'aws.WorkloadIdentityFederation',
            competing: ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_ACCESS_KEY', 'AWS_SECRET_KEY', 'AWS_SESSION_TOKEN', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'AWS_SHARED_CREDENTIALS_FILE', 'AWS_CONFIG_FILE'],
        },
        {
            site: 'aws.static.competing-credential-env', handler: 'aws', base: 'aws.static',
            competing: ['AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_ROLE_ARN', 'AWS_SESSION_TOKEN', 'AWS_PROFILE', 'AWS_DEFAULT_PROFILE', 'AWS_SHARED_CREDENTIALS_FILE'],
        },
        {
            // packer-plugin-azure's UseMSI() only holds while these are ALL unset.
            // client_id is never re-set on this branch (ADO's MSI-scheme connection
            // exposes no distinct client id), so an inherited one must be cleared or
            // it silently substitutes an identity nobody configured (#332). Every
            // branch also clears ARM_METADATA_URL (#333): unlike the PKR_VAR_arm_*
            // fields, packer-plugin-azure reads this BARE env var directly via
            // os.Getenv, bypassing the HCL-variable injection entirely, so an
            // inherited value redirects where the plugin resolves the Azure cloud
            // endpoint -- and therefore where it POSTs the client_secret/client_jwt
            // this task just minted -- regardless of auth scheme.
            site: 'azure.ManagedServiceIdentity.competing-credential-env', handler: 'azure', base: 'azure.ManagedServiceIdentity',
            competing: [
                'PKR_VAR_arm_client_secret', 'PKR_VAR_arm_client_jwt', 'PKR_VAR_arm_client_cert_path', 'PKR_VAR_arm_tenant_id',
                'PKR_VAR_arm_client_id', 'PKR_VAR_arm_oidc_request_url', 'PKR_VAR_arm_oidc_request_token', 'PKR_VAR_arm_use_azure_cli_auth',
                'PKR_VAR_arm_use_interactive_auth', 'ARM_METADATA_URL',
            ],
        },
        {
            // oidc_request_url/token and use_azure_cli_auth are never set by ANY
            // branch of this handler (#332) -- an inherited value re-enables
            // azurerm's OIDC-refresh or az-CLI auth paths outright, outranking the
            // freshly-minted client_jwt this branch injects.
            site: 'azure.WorkloadIdentityFederation.competing-credential-env', handler: 'azure', base: 'azure.WorkloadIdentityFederation',
            competing: ['PKR_VAR_arm_client_secret', 'PKR_VAR_arm_client_cert_path', 'PKR_VAR_arm_oidc_request_url', 'PKR_VAR_arm_oidc_request_token', 'PKR_VAR_arm_use_azure_cli_auth', 'PKR_VAR_arm_use_interactive_auth', 'ARM_METADATA_URL'],
        },
        {
            site: 'azure.ServicePrincipal.competing-credential-env', handler: 'azure', base: 'azure.ServicePrincipal',
            competing: ['PKR_VAR_arm_client_jwt', 'PKR_VAR_arm_client_cert_path', 'PKR_VAR_arm_oidc_request_url', 'PKR_VAR_arm_oidc_request_token', 'PKR_VAR_arm_use_azure_cli_auth', 'PKR_VAR_arm_use_interactive_auth', 'ARM_METADATA_URL'],
        },
        {
            site: 'gcp.static.competing-credential-env', handler: 'gcp', base: 'gcp.static',
            competing: ['GOOGLE_CREDENTIALS', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'CLOUDSDK_AUTH_ACCESS_TOKEN'],
        },
        {
            site: 'gcp.WorkloadIdentityFederation.competing-credential-env', handler: 'gcp', base: 'gcp.WorkloadIdentityFederation',
            competing: ['GOOGLE_CREDENTIALS', 'GOOGLE_OAUTH_ACCESS_TOKEN'],
        },
        {
            site: 'oci.static.competing-credential-env', handler: 'oci', base: 'oci.static',
            competing: ['OCI_CLI_CONFIG_FILE', 'OCI_CLI_PROFILE', 'OCI_CLI_TENANCY', 'OCI_CLI_KEY_FILE', 'PKR_VAR_oci_pass_phrase'],
        },
        {
            site: 'oci.WorkloadIdentityFederation.competing-credential-env', handler: 'oci', base: 'oci.WorkloadIdentityFederation',
            // The API-key selectors matter as much as the OCI_CLI_* ones here: an
            // inherited PKR_VAR_oci_user_ocid is answered by the raw configuration
            // provider at index 0, so the session token would never be consulted.
            competing: ['OCI_CLI_CONFIG_FILE', 'OCI_CLI_PROFILE', 'OCI_CLI_AUTH', 'PKR_VAR_oci_user_ocid', 'PKR_VAR_oci_key_file', 'PKR_VAR_oci_pass_phrase'],
        },
        {
            // #44/#187: an inherited insecure-connection flag would disable vCenter
            // TLS verification for a build whose operator never enabled the toggle.
            site: 'vsphere.static.competing-credential-env', handler: 'vsphere', base: 'vsphere.static',
            competing: ['PKR_VAR_vsphere_insecure_connection'],
        },
    ];

    for (const row of NEUTRALIZE_ROWS) {
        it(`clears competing identity env vars: ${row.site}`, async () => {
            const fixture = clone(COMPLETE[row.base]);
            fixture.env = Object.fromEntries(row.competing.map((name) => [name, 'inherited-from-agent']));
            await run(row.handler, fixture);
            for (const name of row.competing) {
                assert.strictEqual(process.env[name], undefined,
                    `${row.site}: '${name}' was inherited from the agent and can out-rank the credentials this branch injects; it must be cleared`);
            }
        });
    }

    // Every variable that aws-sdk-go-v2 reads (config/env_config.go, v1.30.3). A name that
    // 'environmentVariables' may not set because it selects an identity must not reach
    // Packer from the agent either, unless it is listed as kept, with the reason.
    const AWS_SDK_ENV = [
        'AWS_ACCESS_KEY', 'AWS_ACCESS_KEY_ID', 'AWS_ACCOUNT_ID', 'AWS_ACCOUNT_ID_ENDPOINT_MODE', 'AWS_AUTH_SCHEME_PREFERENCE', 'AWS_CA_BUNDLE',
        'AWS_CONFIG_FILE', 'AWS_CONTAINER_AUTHORIZATION_TOKEN', 'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
        'AWS_DEFAULT_PROFILE', 'AWS_DEFAULT_REGION', 'AWS_DEFAULTS_MODE', 'AWS_EC2_METADATA_DISABLED', 'AWS_EC2_METADATA_SERVICE_ENDPOINT',
        'AWS_ENDPOINT_URL', 'AWS_ENDPOINT_URL_STS', 'AWS_IGNORE_CONFIGURED_ENDPOINT_URLS', 'AWS_PROFILE', 'AWS_REGION', 'AWS_ROLE_ARN',
        'AWS_ROLE_SESSION_NAME', 'AWS_SECRET_ACCESS_KEY', 'AWS_SECRET_KEY', 'AWS_SESSION_TOKEN', 'AWS_SHARED_CREDENTIALS_FILE',
        'AWS_USE_FIPS_ENDPOINT', 'AWS_WEB_IDENTITY_TOKEN_FILE',
    ];
    const KEPT_AWS_ENV: Record<string, Record<string, string>> = {
        'aws.WorkloadIdentityFederation': {},
        'aws.static': {
            AWS_ACCESS_KEY: 'read only when AWS_ACCESS_KEY_ID is not set, and this branch sets it',
            AWS_SECRET_KEY: 'read only when AWS_SECRET_ACCESS_KEY is not set, and this branch sets it',
            AWS_CONFIG_FILE: 'how a local AWS emulator is selected; the keys injected here come before anything in the file',
            AWS_ENDPOINT_URL: 'the same, and only signed requests are sent there',
            AWS_ROLE_SESSION_NAME: 'has no effect without a role',
        },
    };
    for (const [branch, kept] of Object.entries(KEPT_AWS_ENV)) {
        it(`no AWS name that the passthrough refuses survives from the agent: ${branch}`, async () => {
            const refused = AWS_SDK_ENV.filter(name => {
                install({ inputs: { environmentVariables: `${name}=x` } });
                try { applyPassthroughEnvironmentVariables(); } catch { return true; }
                EnvironmentVariableHelper.clearTrackedVariables();
                return false;
            });
            assert.ok(refused.length >= 14, `the policy refuses only ${refused.join(', ')}`);
            const fixture = clone(COMPLETE[branch]);
            fixture.env = Object.fromEntries(refused.map(name => [name, 'inherited-from-agent']));
            await run('aws', fixture);
            assert.deepStrictEqual(refused.filter(name => process.env[name] === 'inherited-from-agent').sort(), Object.keys(kept).sort());
        });
    }

    it('makes the AWS SDK ignore service addresses in ~/.aws/config on the WIF branch only', async () => {
        const fixture = clone(COMPLETE['aws.WorkloadIdentityFederation']);
        fixture.env = { AWS_ENDPOINT_URL_EC2: 'https://ec2.example.net', AWS_IGNORE_CONFIGURED_ENDPOINT_URLS: 'false' };
        const warnings = await runCapturingWarnings('aws', fixture);
        assert.strictEqual(process.env['AWS_IGNORE_CONFIGURED_ENDPOINT_URLS'], 'true');
        assert.ok(warnings.some(w => w.includes('will ignore AWS_ENDPOINT_URL_EC2,')), warnings.join('\n'));

        delete process.env['AWS_ENDPOINT_URL_EC2'];
        assert.deepStrictEqual(await runCapturingWarnings('aws', clone(COMPLETE['aws.WorkloadIdentityFederation'])), []);

        EnvironmentVariableHelper.clearTrackedVariables();
        await run('aws', clone(COMPLETE['aws.static']));
        assert.strictEqual(process.env['AWS_IGNORE_CONFIGURED_ENDPOINT_URLS'], undefined);
    });

    // --- OCI access_cfg_file PIN (#333) --------------------------------------
    // Defense in depth, not a fail-closed guard: the plugin falls back to a config
    // file for every field the template leaves empty. The declaration check on
    // oci_key_file is what refuses that (#391). Pinning access_cfg_file removes the
    // file read entirely, for templates that declare it.

    it('pins access_cfg_file to a path that cannot resolve to a real config file: oci.static.access_cfg_file', async () => {
        await run('oci', clone(COMPLETE['oci.static']));
        const pinned = process.env['PKR_VAR_oci_access_cfg_file'];
        assert.ok(pinned, 'PKR_VAR_oci_access_cfg_file must be set');
        assert.ok(!fs.existsSync(pinned!),
            `the pinned access_cfg_file path must not exist on disk; found a real file at '${pinned}'`);
    });

    // --- SESSION-NAME ROW (#197) ---------------------------------------------

    it('derives a per-run role session name instead of a shared constant: aws.WorkloadIdentityFederation.roleSessionName', async () => {
        await run('aws', clone(COMPLETE['aws.WorkloadIdentityFederation']));
        const sessionName = process.env['AWS_ROLE_SESSION_NAME'];
        assert.ok(sessionName, 'AWS_ROLE_SESSION_NAME must be set on the WIF path');
        assert.notStrictEqual(sessionName, 'AzureDevOps-Packer',
            'a fixed constant collapses CloudTrail attribution across every federated build of every pipeline');
        assert.ok(sessionName!.includes('4242'),
            `the session name must identify the run (CloudTrail userIdentity.arn pivot); got '${sessionName}'`);
        assert.ok(/^[\w+=,.@-]{2,64}$/.test(sessionName!),
            `the session name must satisfy AWS's RoleSessionName grammar; got '${sessionName}'`);
    });

    it('honours an explicit, valid role session name', async () => {
        const fixture = clone(COMPLETE['aws.WorkloadIdentityFederation']);
        fixture.inputs!.awsSessionName = 'release-pipeline-42';
        await run('aws', fixture);
        assert.strictEqual(process.env['AWS_ROLE_SESSION_NAME'], 'release-pipeline-42');
    });

    // --- FAILCLOSED-SET ROWS (#1029 reopen) ----------------------------------
    // Every guard above proves an UPSTREAM accessor (requireIdentityField,
    // assertIdentityValue, ...) rejects an absent/malformed field before
    // EnvironmentVariableHelper.setEnvironmentVariable() is ever called with an
    // empty value. That is exactly the arrangement #1029 reopened over: the
    // property held only because every call site happened to have (and keep) an
    // upstream guard, and the helper's own `required` flag -- added so the
    // guarantee would not depend on that -- was never passed. These rows prove
    // the OTHER half directly: at a representative site per handler, using that
    // handler's real (name, isSecret) call shape, the helper itself now throws
    // on an empty value, independent of whatever guard sits in front of it.
    const FAILCLOSED_REPRESENTATIVE: Array<[string, string, boolean]> = [
        ['aws', 'AWS_ACCESS_KEY_ID', false],
        ['azure', 'PKR_VAR_arm_client_id', false],
        ['base', 'PACKER_GITHUB_API_TOKEN', true],
        ['gcp', 'GOOGLE_APPLICATION_CREDENTIALS', false],
        ['oci', 'PKR_VAR_oci_tenancy_ocid', false],
        ['vsphere', 'PKR_VAR_vsphere_password', true],
    ];

    for (const [handler, name, isSecret] of FAILCLOSED_REPRESENTATIVE) {
        it(`empty ${name} throws from the helper itself, not just the upstream guard (representative site: ${handler})`, () => {
            assert.throws(
                () => EnvironmentVariableHelper.setEnvironmentVariable(name, '', isSecret, true),
                /was not set because the value was empty or undefined/,
                `${handler}'s ${name} call now passes required:true -- the helper must fail closed even if a future change drops the upstream guard`);
        });
    }

    // --- STRUCTURAL ROW: the matrix itself must have no unguarded cell --------
    // This is what keeps the table above honest: a NEW handler, or a new branch
    // in an existing one, appears as a new matrix cell and fails here until it
    // is guarded or carries a code-verified @credential-exempt marker.

    // This repository no longer carries the gate: it is the shared composite
    // `auth-parity-matrix`, and this job `uses:` it by SHA before the suite runs,
    // which is what makes the bytes asserted here the bytes the pin names.
    // sharedGate() THROWS when it cannot find them -- never skips. Resolved in a
    // before() rather than at module scope: Tests/L0.ts imports this file among
    // others, and a module-level throw prints "Exception during run" and runs zero
    // tests in the whole task, hiding every sibling suite.
    let gate: string;
    before(() => {
        gate = sharedGate(path.resolve(__dirname, '../../../..'), 'auth-parity-matrix',
            'auth-parity-matrix.cjs');
    });

    it('the auth-parity-matrix gate reports zero UNGUARDED cells', () => {
        const repoRoot = path.resolve(__dirname, '../../../..');
        const out = execFileSync(process.execPath, [gate, repoRoot, '--json'], { encoding: 'utf8' });
        const report = JSON.parse(out) as {
            cells: Array<{ site: string; verdict: string; detail: string }>;
            unguarded: number;
        };
        assert.ok(report.cells.length > 0, 'the signature must enumerate at least one cell');
        assert.strictEqual(report.unguarded, 0,
            'unguarded credential cells: ' + report.cells.filter((c) => c.verdict === 'UNGUARDED')
                .map((c) => `${c.site} (${c.detail})`).join('; '));
    });
});
