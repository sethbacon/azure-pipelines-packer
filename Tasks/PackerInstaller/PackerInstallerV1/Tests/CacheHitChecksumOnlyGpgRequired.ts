import { runCacheHit } from './cache-hit-scenario';

// A registry install was cached on its checksum alone; this job requires a signature.
runCacheHit({
    inputs: { downloadSource: 'hashicorp' },
    trust: { signed: false, sources: ['registry:https://registry.example.com#packer'] },
});
