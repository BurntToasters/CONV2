# Release preflight build checks: failure modes

Written before the `--build` checks in `scripts/release-preflight.js`. Proof:
`scripts/release-preflight.test.mjs` (injected environments, no real `.env`).

## When the checks run

1. A `release:*` build does not run them, because `prerelease:prepare` does not
   load `.env` or does not pass `--build`.
2. A mistyped flag is ignored and the checks are silently skipped.
3. `release:preflight` or `release:publish` demands signing variables or reads
   the v1 feed release.

## Signing variables

4. A missing or blank variable is found only at the signing step.
5. Only the first problem is reported, so each retry finds the next one.
6. `GPG_KEY_ID` is an email or a name, which draft verification refuses later.
7. A valid key ID (`0x`, lower case, 8 to 16, 40 or 64 digits) is refused, or
   another length is accepted.
8. A value the build treats as optional (the updater key password, also when
   empty) blocks the build.
9. A Windows or macOS variable is demanded on another system.
10. Azure variables are demanded with `SKIP_WIN_CODESIGN=1`, or skipped for a
    value the build does not treat as a skip.
11. A legacy macOS name that the build accepts is refused.
12. The macOS identity is not in the keychain, or the notarization variables are
    split across the two credential sets with neither complete.

## Output

13. A value, part of a value or its length appears in an error or warning,
    including through a keychain error that names the team ID.

## CONV2 1 feed

14. `legacy-v1-feed.json` is missing, malformed or names no v1 tag.
15. `sourceTag` is a draft, a prerelease or missing on GitHub, or an API failure
    counts as a pass.
16. Network calls run before local problems are reported.
