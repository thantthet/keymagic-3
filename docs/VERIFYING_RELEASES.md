# Verifying KeyMagic 3 Release Downloads

Release builds come from the `Release` GitHub Actions workflow (`.github/workflows/release.yml`),
which runs when a `v*` tag is pushed. For each published file, the build records a signed
[build provenance attestation](https://docs.github.com/actions/security-for-github-actions/using-artifact-attestations).
The attestation ties the file's SHA-256 hash to this repository, the workflow, and the exact commit and tag it was built from.

Each attestation is made from the final file, after platform signing, so it matches the published file exactly:

| File | Attested after |
|------|----------------|
| `KeyMagic3-Setup-<ver>.exe` | SignPath signs the installer (`build-windows.yml`, job `sign-installer`) |
| `KeyMagic3-<ver>.dmg` | Developer ID signing, notarization and stapling (`build-macos.yml`) |
| `keymagic3_<ver>_<arch>.deb`, `keymagic3-<ver>-1.<arch>.rpm` | GPG signing (`build-linux.yml`) |

## How to verify

Install the [GitHub CLI](https://cli.github.com/) and sign in with `gh auth login`, then run:

```bash
gh attestation verify KeyMagic3-Setup-1.0.0.exe --repo thantthet/keymagic-3
```

If it succeeds, the file was built by this repository's GitHub Actions and has not been changed since.
The output shows the workflow and the commit/tag (`refs/tags/v…`) that built it.
If it fails, or reports no attestation, don't trust the file.

To also require that the build came from a release tag:

```bash
gh attestation verify KeyMagic3-Setup-1.0.0.exe --repo thantthet/keymagic-3 \
  --source-ref refs/tags/v1.0.0
```

Attestations are also listed at https://github.com/thantthet/keymagic-3/attestations.

Releases made before attestations were added (up to and including v1.0.0) have no attestation.

## Notes for maintainers

- The attesting jobs need `id-token: write` and `attestations: write`. Called (reusable) workflows can only
  use permissions their caller grants, so the `build-*` jobs in `release.yml` grant them too, along with
  `actions: read`, which SignPath needs to download the artifacts it signs.
- Attest steps only run when `sign: true`, so unsigned test builds are not attested.
- Any workflow that calls `build-windows.yml`, `build-macos.yml` or `build-linux.yml` must grant the same
  permissions, even with `sign: false`. GitHub checks job permissions before the run starts and rejects it otherwise.
