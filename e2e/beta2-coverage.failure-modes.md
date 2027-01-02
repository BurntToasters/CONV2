# 2.0.0-beta.2 E2E coverage: failure modes

Written before the scenarios. Each row is a way a check could pass wrongly or fail for the wrong reason.

| #   | Scenario               | Failure mode                                                             | Guard                                                                           |
| --- | ---------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| B01 | theme switching        | Attributes set directly skip the app's transition guard.                 | Switch with the settings controls; wait for `data-theme-switching` to go.       |
| B02 | theme switching        | A click does nothing and the old theme is checked again.                 | Wait for `data-theme`, `data-ui-style` and the saved setting.                   |
| B03 | theme colors           | Stale text keeps the previous theme's color, or a probe matches nothing. | Compare probes to theme variables, scan all visible text, fail on no match.     |
| B04 | logs in Light          | An empty log has no text, so axe passes.                                 | Put a line in the log and require it before axe.                                |
| B05 | button-hover-contrast  | WebDriver pointer moves never set `:hover`, so rest is measured twice.   | Mirror `:hover` rules onto an attribute; require the hover background.          |
| B06 | button-hover-contrast  | A real pointer rests on the button (rest equals hover).                  | Do not require rest and hover to differ.                                        |
| B07 | button-hover-contrast  | A translucent background is read as opaque, or mid-fade.                 | Composite the ancestor layers after animations settle; require opacity 1.       |
| B08 | button-hover-contrast  | The dialog is confirmed and Trash stays on.                              | Always cancel, then assert the saved setting is off.                            |
| B09 | update-download-cancel | The download ends before the cancel.                                     | The loopback body never completes.                                              |
| B10 | update-download-cancel | Only the button changes; the transfer keeps running.                     | The server must see the connection close.                                       |
| B11 | update-download-cancel | The live feed answers instead of loopback.                               | Override the endpoint and count requests on the server.                         |
| B12 | update-download-cancel | The offer after a cancel is a dead label.                                | A second click must request the download again.                                 |
| B13 | update-download-cancel | The override or offer leaks into later scenarios.                        | Answer 204 to a last check and mark the build unpackaged.                       |
| B14 | stale-stage-sweep      | The unknown-file folder survives for another reason.                     | It differs from the removed folder by that file only.                           |
| B15 | original-retained      | A queue started through the API never draws the list.                    | Start it with the Convert button.                                               |
| B16 | original-retained      | The change lands after verification.                                     | Change on first progress of a long clip; a late change fails on a missing file. |
| B17 | original-retained      | A user's file reaches the Trash, or the setting stays on.                | Only a generated copy in the scenario folder; restore in `finally`.             |
| B18 | original-retained      | Another warning (low disk) satisfies the check.                          | Match the retained-original sentence.                                           |
| B19 | shortcut-labels        | No element matches, or the bridge rejects the Command symbol.            | Require a footer key; return ASCII-escaped JSON.                                |
| B20 | input-types WMV        | The fixture is not ASF with WMV2 and WMA2.                               | Probe the fixture before converting it.                                         |
| B21 | legacy-import/import   | A CI screen clamps the imported window.                                  | Seed 901x611, distinct from every default.                                      |
| B22 | selection cleanup      | `isDisplayed()` is false mid fade-in, so files stay selected.            | Decide by the list rows and wait until it is empty.                             |
| B23 | button-hover-contrast  | A file is still selected, so the enabled accent button is measured.      | Empty the selection; require no file rows and a disabled button.                |
| B24 | button-hover-contrast  | Opacity fades label and background, and the ratio ignores it.            | Blend both toward the backdrop by the opacity before comparing.                 |
| B25 | button-hover-contrast  | A later rule puts the accent back while disabled (flat `!important`).    | Measure both UI styles; require the `--bg-tertiary` background.                 |
| B26 | button-hover-contrast  | The Settings dialog covers or changes the measured button.               | Measure before the update offer opens Settings; require it closed.              |
| B27 | button-hover-contrast  | The flat style stays on for later scenarios.                             | Restore dark and glass after the disabled measurements.                         |
