---
air: 0
effort: S
harness: [any]
model: medium
repos:
  - url: https://github.com/plotting-oss/PlotKit.jl.git
    ref: main
    fork: true
setup:
  - cd repo/PlotKit.jl && julia --project=. -e 'using Pkg; Pkg.instantiate()'
check: cd repo/PlotKit.jl && julia --project=. -e 'using PlotKit'
deliver: pr
timeout: 2h
---

## Task

Fix the off-by-one in PlotKit.jl's `ticks` for ranges that end on a tick.

PlotKit.jl is an upstream open-source package that we can't push to. `ticks(0, 10; step = 2)` returns
`[0, 2, 4, 6, 8]`: the end of the range is dropped when it falls on a tick. It should return
`[0, 2, 4, 6, 8, 10]`. The bug is in the loop bound in `src/ticks.jl`.

air pushes the branch to the volunteer's own fork of PlotKit.jl and opens a draft pull request on
plotting-oss/PlotKit.jl from there; we mark it ready after a look. Write the summary in `out/REPORT.md` for
the upstream maintainers: what was wrong, the fix, and the new tests.

## Done when

- `ticks(0, 10; step = 2) == [0, 2, 4, 6, 8, 10]`, and a range that doesn't end on a tick is unchanged.
- New cases in `test/ticks.jl` cover both, and `julia --project=. -e 'using Pkg; Pkg.test()'` passes in
  `repo/PlotKit.jl`.
- The change follows the package's style: no new dependencies, no reformatting of untouched code.

## Context

The package is checked out in `repo/PlotKit.jl`. `src/ticks.jl` holds `ticks`; its tests are in
`test/ticks.jl`. `CONTRIBUTING.md` asks for a NEWS.md entry under "Unreleased" for every fix.

## Notes

Keep the PR to this one fix: upstream reviews small PRs faster.
