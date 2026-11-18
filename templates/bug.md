A bug is refined when someone who was not in the planning conversation can reproduce it and knows
when it is fixed: every required section has real content (no placeholders, no "TBD").

## Summary
3 to 6 lines in plain words for a reader with zero context: what goes wrong, who is affected and
how badly. No class names, endpoints or jargon.

## Context
Where and when it happens (environment, version, data involved), how it was found, and what is
already known about the cause.

## Steps to reproduce
Numbered, concrete steps that reproduce the problem from a known starting point.

## Expected vs actual
- **Expected:** the correct behaviour.
- **Actual:** the observed behaviour, with the error or the wrong output.

## Acceptance criteria
<!-- dev-rover: acceptance-criteria -->
A list, one criterion per item: what "fixed" means, observable through the steps to reproduce.
Include a regression test that fails before the fix.
