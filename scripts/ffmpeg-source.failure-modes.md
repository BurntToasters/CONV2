# FFmpeg source pin: failure modes

Written before `scripts/ffmpeg-source.cjs`. Proof: `npm run test:e2e:ffmpeg-refresh`.

## `.ffmpegrc`

1. The file is missing, or a line has no `=`.
2. A key is missing, empty, repeated or unknown (a typo must not be ignored).
3. The version is not digits separated by dots (`v9.1`, `9.1-rc1`, `9..1`, an inline comment).
4. CRLF endings, a BOM, comments or blank lines break parsing.

## URL

5. Not HTTPS, or a scheme written without `//`.
6. Credentials, query or fragment, including an empty `?`, `#` or `@`.
7. Spaces or backslashes that the URL parser would silently rewrite.
8. A github.com page that is not a repository, `releases/tag/<tag>` or
   `releases/download/<tag>` is treated as a folder, which skips the report.
9. `www.github.com`, a trailing dot or a custom port avoids the GitHub rules.
10. Dot segments or encoded characters change which repository or tag is used.
11. A repository URL picks the wrong tag, or keeps `.git` or a slash in the name.
12. A 404 does not say which tag was tried or how to name another one.

## Build report

13. A GitHub source has no report, or it is not JSON, and the update continues.
14. `success` is not `true`, or `version` differs from the pin.
15. No entry, or two entries, match the archive name.
16. The recorded hash is missing, malformed or different, and the archive is
    still extracted or installed.
17. A folder source looks checked when no report exists.

## Fetched binaries and notices

18. The host binary reports another version (`9.1.1` for `9.1`).
19. A valid `n9.1` or `9.1-suffix` build is refused.
20. Notice files are deleted before a maintainer reads them. Only
    `THIRD-PARTY-NOTICES.txt` is installed, and only with its own binaries.

## Version text in notices

21. `9.1` is satisfied by `9.1.1`, `19.1` or `1.9.1`.
22. Only the first stale file is reported.
23. Scratch workspaces without those files fail.
24. A stale notice forces a pointless download, or fails CI payload setup.

## Third-party notices

25. A notice describes another FFmpeg build: its binary hashes differ from
    `checksums.json`.
26. A notice was edited, cut short or got CRLF endings.
27. A target has no notice, or has the notice of another target.
28. An update installs new binaries but leaves the old notices.
29. The reviewed notice changes between the preview and the apply.
30. A source without notices is applied, and a later check passes.
31. A package lacks a notice or holds different bytes
    (`scripts/verify-packaged-ffmpeg.cjs`).
32. A missing notice blocks the CI payload setup, as in 24.
33. A plain download replaces the target folder and drops its committed notice.
