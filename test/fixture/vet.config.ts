// A tiny app for vet's own tests: just enough files for the plan to have something to reach.
import { defineConfig } from '../../src/config';

export default defineConfig({
  sources: ['src'],
  global: ['package.json', 'vet.config.ts'],
  aliases: { '@/': 'src/' },
  tests: { files: ['test/**/*.check.ts'], command: ['bun', 'test'] },
  web: { command: ['true'], port: 0 },
  screens: {
    beacon: { route: '/', file: 'src/app/(tabs)/index.tsx', steps: ['see start'] },
    settings: { route: '/settings', file: 'src/app/settings.tsx', steps: ['see settings-reset'] },
    'settings-pro': { route: '/settings', file: 'src/app/settings.tsx', steps: ['see settings-pro'] },
    workshop: { route: '/workshop', file: 'src/app/(tabs)/workshop.tsx' },
    stats: { route: '/stats', file: 'src/app/(tabs)/stats.tsx' },
  },
  flows: 'flows',
});
