import { defineConfig, type Plugin } from 'vite';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

// Emits sw.js with the list of every built file, so the whole app is cached
// on first visit and opens with no connection afterwards.
function serviceWorker(): Plugin {
  return {
    name: 'couloir-sw',
    apply: 'build',
    generateBundle(_opts, bundle) {
      const pub = 'public';
      const walk = (d: string): string[] =>
        readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [relative(pub, join(d, f))]));
      const files = ['./', './index.html', ...Object.keys(bundle), ...walk(pub)]
        .filter((f) => f !== 'index.html' && !f.endsWith('.map'))
        .map((f) => (f.startsWith('./') ? f : './' + f.split('/').map(encodeURIComponent).join('/')));
      const src = readFileSync('src/sw-template.js', 'utf8')
        .replace('__PRECACHE__', JSON.stringify([...new Set(files)], null, 1))
        .replace('__VERSION__', Date.now().toString(36));
      this.emitFile({ type: 'asset', fileName: 'sw.js', source: src });
    },
  };
}

export default defineConfig({
  base: './',
  build: { target: 'es2022', chunkSizeWarningLimit: 2000 },
  worker: { format: 'es' },
  plugins: [serviceWorker()],
});
