import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createCertificates } from './certificates.mjs';
const dir = await mkdtemp(join(tmpdir(), 'runaway-bench-tls-'));
await createCertificates(dir);
console.log(dir);
