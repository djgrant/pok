import { changesetsVersionCommand } from 'pok-plugins';

const manifest = (dir: string) => ({ file: `packages/${dir}/package.json`, build: false as const });

// Lockstep within each group comes from the `fixed` groups in
// .changeset/config.json, which must list the same packages.
export const command = changesetsVersionCommand({
  packages: {
    scoped: {
      packages: [manifest('core'), manifest('op'), manifest('terminal')],
    },
    cli: {
      tag: 'cli-v%s',
      commit: 'release: cli v%s',
      packages: [manifest('cmd'), manifest('create')],
    },
  },
});
