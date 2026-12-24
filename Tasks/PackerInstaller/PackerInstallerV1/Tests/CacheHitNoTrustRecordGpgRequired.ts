import { runCacheHit } from './cache-hit-scenario';

// The entry predates trust records, so it counts as checksum-only.
runCacheHit({
    inputs: { downloadSource: 'hashicorp' },
});
