# Changelog

## 0.1.1

### Changed

- Release publishing now runs on the maintainer's machine: the exact npm
  tarball is published, downloaded and installed into an isolated DSH before a
  version tag exists. GitHub Actions only verifies that release and publishes
  the matching GitHub Release assets and notes.
- Curated marketplace screenshots now show the converged workbench groups and
  single-row conversation pointer instead of the previous interface.

### Fixed

- Installation documentation no longer claims that Boost + Teamwork can be
  installed from dsh-market before its catalog entry has been accepted.
