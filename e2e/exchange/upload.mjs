// Keep the Actions-only SDK and its ESM loader outside the Playwright worker.
import { DefaultArtifactClient } from '@actions/artifact';
import { join } from 'node:path';

const [name, root] = process.argv.slice(2);
const client = new DefaultArtifactClient();
await client.uploadArtifact(name, [join(root, name)], root, { retentionDays: 1 });
