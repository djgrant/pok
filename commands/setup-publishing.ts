import { setupPublishingCommand } from 'pok-plugins';

const manifest = (dir: string) => ({ file: `packages/${dir}/package.json`, build: false as const });

export const command = setupPublishingCommand({
  packages: ['core', 'op', 'terminal', 'cmd', 'create'].map(manifest),
});
