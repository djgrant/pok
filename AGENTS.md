# Pok

## Release a new version

GitHub Actions tests the release and publishes the packages to npm. You need push access and a signed-in `gh`, but not an npm login.

1. Start from an up-to-date `main` with no uncommitted changes.
2. Check that `.changeset/` has a file for each change that users will notice. Write a missing one by hand, because `pok changeset` needs a terminal:

   ```md [.changeset/short-name.md]
   ---
   "@pokit/core": minor
   ---

   Say what changed for someone who uses the package.
   ```

   `@pokit/core`, `@pokit/op` and `@pokit/terminal` share a version. `pokit` and `create-pokit` share another.

   Commit and push what you add.
3. Run `pnpm exec pok version`. It sets the new versions, writes the changelogs, and pushes the commit and its tags to `main`.
4. Run `pnpm exec pok publish --yes`. It moves the `release` branch to that commit, and waits while GitHub runs the tests and publishes every version that npm doesn't have. If the tests fail, GitHub publishes nothing.

If the publish fails, fix the cause and run step 4 again. It skips the versions that npm already has.

After the publish, the command moves this repository to the published versions, opens the next `-dev.0` versions, and pushes that commit to `main`. If only this part fails, run `pnpm exec pok post:publish`.

Before you publish a new package for the first time, ask the user to run `pnpm exec pok setup-publishing --only <name>`, which needs their npm login. It creates the package on npm with an empty placeholder version, and lets GitHub publish it. Release the package within 2 days, or npm takes that permission away.
