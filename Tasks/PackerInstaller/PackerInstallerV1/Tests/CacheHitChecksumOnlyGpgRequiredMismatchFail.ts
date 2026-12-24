import { runCacheHit } from './cache-hit-scenario';

// As CacheHitChecksumOnlyGpgRequired, but the cached binary is not the signed release.
runCacheHit({
    inputs: { downloadSource: 'hashicorp' },
    trust: { signed: false, sources: ['registry:https://registry.example.com#packer'] },
    freshBinary: 'different',
});
