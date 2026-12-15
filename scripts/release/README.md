# Hikoo desktop releases

[hikoohq/hikoo](https://github.com/hikoohq/hikoo/releases) hosts the Hikoo desktop app and five standalone apps. Its release workflow checks out the eight source commits from `release-pins.json` at the triggering Hikoo commit. Each platform builds and signs the plugins once and reuses them in the standalone apps. All desktop apps use the release version.

## Prepare a release

Commit the desired desktop version in `vortex-of-ai` and land the related source changes on each repository's `main`. Refresh the pins in the Hikoo checkout.

```bash
node scripts/release/prepare-release.mjs --hikoo-dir ../hikoo --pins-only --from-remote
```

Review and land `release-pins.json` on `hikoohq/hikoo` main. Tag the reviewed Hikoo commit as `vX.Y.Z` and push the tag, or dispatch the workflow against the selected branch or tag. Tag-triggered runs use the pins at that commit, build all apps, require OS signing, and register all platform releases. SemVer prerelease tags go to beta.

```bash
gh workflow run release.yml --repo hikoohq/hikoo --ref main \
  -f apps=main-only -f dry_run=true -f allow_unsigned_dry_run=true
```

Use `apps=all` to verify the full matrix. Manual runs use the pins at the selected ref's commit and the version from the pinned Vortex desktop package. Pass a SemVer `version` to override it. Use `channel=beta` for prereleases. Other inputs include `min_supported_version`, `allow_unsigned_publish` for OS installers, and `skip_platform_register`. An unsigned dry run generates temporary Ed25519 keys and skips OS signing. A stable full-suite release updates an existing download index. A successful same-repository publish dispatches `deploy-site.yml` if present on `main`.

## GitHub Actions configuration

Configure the protected `release` environment on `hikoohq/hikoo` with required reviewers and deployment rules for release tags and approved dispatch refs. Store release secrets in that environment. Preflight validates credential availability using `HAS_*` boolean markers. The signing and registration steps receive the credentials they consume.

Publishing targets the current repository and uses its `GITHUB_TOKEN`. To publish to another repository, set `HIKOO_RELEASE_REPO` and provide a fine-grained `HIKOO_RELEASES_TOKEN` with `Contents: Read and write` on the target. For pinned repositories that still require authentication, provide a separate `HIKOO_ORG_READ_TOKEN` with `Contents: Read-only` for source checkout.

| Purpose | Secrets |
| --- | --- |
| Ed25519 plugin and release signing | `HIKOO_RELEASE_PRIVATE_KEY_PEM`, `HIKOO_RELEASE_PUBLIC_KEY_PEM` |
| macOS Developer ID signing | `MACOS_CERTIFICATE_P12` (base64), `MACOS_CERTIFICATE_PASSWORD`, `MACOS_SIGN_IDENTITY` |
| Apple notarization | `APPLE_API_KEY_P8`, `APPLE_API_KEY_ID`, `APPLE_API_ISSUER` |
| Windows Authenticode | `WIN_CSC_LINK` (base64 PFX), `WIN_CSC_KEY_PASSWORD` |
| Platform registration | `HIKOO_PLATFORM_ORIGIN`, `HIKOO_INTERNAL_SECRET` |

Configure the platform backend with the same Ed25519 public key used in the desktop packages. Keep signing keys, certificates and environment files outside Git. Transfer shared credentials through the team vault.

## Artifacts and recovery

The GitHub release includes the installers, a global `SHA256SUMS.txt`, each app's `SHA256SUMS-<appCode>.txt` and `manifest-<appCode>.json`, and the Schema v1 `releases-latest.json`. The publish job registers and reads back the primary installer for each app and platform.

Rerun the publish job with the same build artifacts to recover a failed registration. The job verifies all existing GitHub asset digests before reusing a release tag.

To rebuild platform records from an existing release, supply the release key and platform credentials above. Check the payloads with `--dry-run` first.

```bash
node scripts/release/sync-github-release.mjs --tag vX.Y.Z --dry-run
```

The local release helper builds the Hikoo desktop app. It reads `<workspace>/hikoo/release-pins.json` by default. Use `--pins <path>` to pass a Hikoo pins file explicitly, and `--local-workspace` to check or build from existing clones instead of fetching the pinned commits into a clean workspace. An intentional backport can use older pins with `--allow-behind`. See `--help` for signing credentials and installer targets.

```bash
pnpm run release:local -- --check --local-workspace --pins ../hikoo/release-pins.json
```
