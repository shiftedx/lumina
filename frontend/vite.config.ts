import { configDefaults, defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';

export default defineConfig({
  plugins: [react()],
  server: {
    host: '127.0.0.1',
  },
  build: {
    rollupOptions: {
      input: {
        index: resolve(__dirname, 'index.html'),
        offline: resolve(__dirname, 'music-offline.html'),
      },
      output: {
        // Keep re-exported Lucide artwork with its consumers. Pulling every
        // dependency of the icon adapter into a shared chunk bloats offline.
        onlyExplicitManualChunks: true,
        // Reserve the budgeted palette prefix for CommandPalette, not Lucide's palette icon.
        chunkFileNames(chunk) {
          if (chunk.facadeModuleId?.includes('/src/features/palette/CommandPalette')) return 'assets/palette-[hash].js';
          if (chunk.name === 'palette') return 'assets/lucide-palette-[hash].js';
          return 'assets/[name]-[hash].js';
        },
        manualChunks(id) {
          // Share one lazy music stylesheet across the catalog and listening room.
          if (/\/src\/features\/music\/(music|musicCuration|musicPlaylists|player)\.css$/.test(id)) return 'music-styles';
          if (/\/node_modules\/(react|react-dom|scheduler)\//.test(id)) return 'vendor';
          // Field needs Eye without importing the app entry. Save is shared
          // across lazy routes including Music and would add a first-play request.
          if (id.includes('/node_modules/lucide-react/') && (!id.includes('/icons/') || /\/(eye|save)\.js$/.test(id))) return 'vendor';
          // The application-wide compatibility surface is shared by every route. Keep it distinct from
          // primitive implementation cost, while the SVG geometry remains a separately cached asset.
          if (id.includes('/src/luminaIcons.tsx') || id.includes('/src/ui/lumina-media-sprite.svg')) return 'icons';
          if (id.includes('/src/ui/')) return 'ui';
          return undefined;
        },
      },
    },
  },
  test: {
    environment: 'jsdom',
    setupFiles: ['./src/test/setup.ts'],
    // Setup's cleanup unmounts before each file's afterEach resets mocks/timers.
    sequence: { hooks: 'list' },
    exclude: [...configDefaults.exclude, 'e2e/**'],
  },
});
