# Releasing to npm

rk86-cc is published to npm as [rk86-cc](https://www.npmjs.com/package/rk86-cc)
by the **publish** workflow (`.github/workflows/publish.yml`), with npm
trusted publishing and a provenance statement. No npm token is involved.
Replace `X.Y.Z` with the new version.

## 1. Prepare the release

1. `just bump` sets the next patch version in `package.json`; for a minor or
   major release edit it by hand.
2. Commit as `release: X.Y.Z` and push to `master` (or merge a pull request).
   Wait for CI to pass.

## 2. Tag

From a clean `master` that matches `origin/master`:

```sh
git checkout master && git pull --ff-only
just tag                 # pushes vX.Y.Z
```

The tag starts the workflow:

1. `check` fails unless the tag is `v` plus the version in `package.json` and
   the tagged commit is on `master`, then runs the type check and the tests.
2. `npm` packs the package, which builds `dist/cc80.js` from the tagged
   source, compiles every example with the packed compiler under Node and
   compares the results with the sources under Bun, then publishes the
   tarball. A version that is already on npm counts as done, so a failed run
   can be re-run.

A version on npm cannot be replaced. To withdraw one, deprecate it
(`npm deprecate rk86-cc@X.Y.Z "<reason>"`) and release a fixed version.

## If publishing fails

**E403 or E404 before uploading**: the trusted publisher on npmjs.com must
name repository `begoon/rk86-cc`, workflow `publish.yml` and environment
`npm`. Check it with `npm trust list rk86-cc`. Do not add an npm token
instead.

## One-time setup

1. Create the GitHub environment `npm` in this repository. Add required
   reviewers to it to gate publishing.
2. Add the trusted publisher (needs `npm login` and your one-time password):

   ```sh
   npm trust github rk86-cc --file publish.yml \
     --repository begoon/rk86-cc --environment npm --allow-publish
   ```

3. Optionally, set the package on npmjs.com to disallow publishing with
   tokens.
