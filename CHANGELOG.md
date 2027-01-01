# Changelog

## Unreleased

- Added an offline inference benchmark comparing the current swarm with
  upstream `d0302b8` on identical local Git changes, including a six-PR
  prefix measurement and a simulated three-voter verification pass.
- Added paired comparison of recorded runs with optional manual labels for
  recall, false positives and agreement with verifier votes. See the
  [efficiency plan and measurement guide](docs/efficiency.md).
