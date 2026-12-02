/**
 * Vitest global setup — builds dist/manifestWorker.js and
 * dist/dbmlParseWorker.js from src before any test runs.
 *
 * ManifestService parses manifests in a worker thread. Under vitest (unbundled)
 * it resolves that worker from `<root>/dist/manifestWorker.js`, so on a fresh
 * clone (no dist/) every manifest test fails, and a stale dist/ would silently
 * exercise old worker code. Only the worker entry is built here (milliseconds);
 * `npm run build` still owns the extension + webview bundles.
 *
 * The DBML parse worker likewise: the tests that read through the real
 * worker thread (dbmlParsePool.test.ts, openPrefetch.test.ts) load
 * `dist/dbmlParseWorker.js`, which CI's test job never builds otherwise.
 *
 * Keep these options in sync with `workerConfig` and `dbmlParseWorkerConfig`
 * in esbuild.js.
 */
import * as path from 'path';
import { build } from 'esbuild';

export default async function globalSetup(): Promise<void> {
  const root = path.resolve(__dirname, '..');
  for (const name of ['manifestWorker', 'dbmlParseWorker']) {
    await build({
      entryPoints: [path.join(root, 'src', 'workers', `${name}.ts`)],
      bundle: true,
      outfile: path.join(root, 'dist', `${name}.js`),
      format: 'cjs',
      platform: 'node',
      target: 'node18',
      sourcemap: true,
      treeShaking: true,
      logLevel: 'warning',
      // The workspace packages from source, as tsconfig.json's `paths` give them to esbuild.js.
      tsconfig: path.join(root, 'tsconfig.json'),
    });
  }
}
