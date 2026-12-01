# Releasing

Releases are built and published by `.github/workflows/release.yml`. It never runs on ordinary pushes.

## Cut a release

```bash
# 1. bump server/package.json "version" (e.g. 0.2.0), commit, push to main
# 2. tag that commit and push the tag
git tag v0.2.0
git push origin v0.2.0
```

The workflow then:

1. **test**: `npm ci`, typecheck, and the server tests.
2. **bundle**: checks the tag matches `server/package.json` (`v0.2.0-rc.1` is checked against `0.2.0`), then runs `scripts/build-windows-bundle.sh` (Docker builds the worker and server, downloads Node and verifies it against nodejs.org's checksums, zips everything, and checks the zip's contents).
3. **release**: creates the GitHub Release `ZK Bridge v0.2.0` with `zk-bridge-windows-x64-v0.2.0.zip`, its `.sha256`, install notes, and auto-generated change notes. A tag containing `-` (such as `v0.2.0-rc.1`) is marked a pre-release.

Nothing is published if the tests fail, the version doesn't match, or the bundle checks fail.

## Try it without publishing

Actions > Release > **Run workflow** builds the zip from any branch and attaches it to the run as an artifact (kept 14 days). No release is created.

## Re-running

Re-running a failed release job for the same tag replaces the assets of the existing release and leaves its notes untouched. To redo a release completely: `gh release delete v0.2.0 --cleanup-tag --yes`, fix, and tag again.

## What the zip contains

The Windows runtime (Node), the server, the worker and proxy DLL, the PowerShell scripts, config examples, docs, and the SDK DLLs committed under `sdk/`. It does not contain your `config/devices.yaml`, API keys, or anything from `.env`.
