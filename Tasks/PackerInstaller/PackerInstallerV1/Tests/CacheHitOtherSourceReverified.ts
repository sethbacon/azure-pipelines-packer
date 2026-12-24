import { runCacheHit } from './cache-hit-scenario';

// No signature required, but the entry was only ever checked against another source.
runCacheHit({
    inputs: { downloadSource: 'mirror', mirrorBaseUrl: 'https://mirror.example.com/packer', requireGpgSignature: 'false' },
    trust: { signed: false, sources: ['registry:https://registry.example.com#packer'] },
});
