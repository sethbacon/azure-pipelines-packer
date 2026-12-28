import childProcess = require('child_process');
import path = require('path');

/**
 * No test may start the Packer that is installed on the machine. It takes seconds on a
 * cold CI machine and is missing on others, so such a test times out now and then: it
 * stopped the release of 1.7.2. Stub what starts it, as CredentialFailClosedMatrixL0 does.
 */
const realSpawn = childProcess.spawn;

before(() => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- replaces an overloaded function
    (childProcess as any).spawn = (file: string, ...rest: unknown[]) => {
        if (/^packer(\.exe)?$/i.test(path.basename(file))) {
            throw new Error(`This test started the real Packer (${file}). Stub the call instead.`);
        }
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
        return (realSpawn as any)(file, ...rest);
    };
});

after(() => { childProcess.spawn = realSpawn; });
