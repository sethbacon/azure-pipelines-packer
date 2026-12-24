import { runCacheHit } from './cache-hit-scenario';

// No signature required, and the entry was checked against this same mirror.
runCacheHit({
    inputs: { downloadSource: 'mirror', mirrorBaseUrl: 'https://mirror.example.com/packer/', requireGpgSignature: 'false' },
    trust: { signed: false, sources: ['mirror:https://mirror.example.com/packer'] },
});
