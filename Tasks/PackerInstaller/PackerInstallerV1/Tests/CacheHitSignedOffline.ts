import { runCacheHit } from './cache-hit-scenario';

// A signature-verified entry satisfies every job, whatever source it came from.
runCacheHit({
    inputs: { downloadSource: 'mirror', mirrorBaseUrl: 'https://mirror.example.com/packer/', requireGpgSignature: 'false' },
    trust: { signed: true, sources: ['hashicorp'] },
});
