# The visual pass

The page's states as PNG files, one per state, width and theme, from `test/e2e/gallery.spec.ts`, read against the list below by a reviewer who can see images. The spec captures each state with its own element scrolled into the frame and asserts nothing else about the page; this page says what the reviewer looks for and how a finding is filed.

## The captures

One file per state, width and theme, one folder per container run:

```text
test-results/gallery/ubuntu-root/devices-1280-dark.png
                     <image>-<user>/<state>-<width>-<theme>.png
```

| Part | Values |
| --- | --- |
| image | `ubuntu`, `debian`, `fedora`: the container's os-release ID |
| user | `root`, `limited`: who the Cockpit session runs as (`HARNESS_USER`); `admin-access-alert` exists in the limited world alone |
| state | one per test in the spec, named as the test is: `service-stopped`, `devices`, `pairing-confirm` |
| width | `900`, `1280`, `2000` CSS pixels wide; every capture is 1000 tall |
| theme | `light`, `dark`: the browser's `prefers-color-scheme`, which the shell and the page follow |

## The pass

1. Capture: `HARNESS_SPEC=gallery bun run e2e` (`HARNESS_IMAGE` and `HARNESS_USER` pick the world), or download the e2e job's `gallery-<image>-<user>` artifact from a run of `ci.yml`.
2. Read: the reviewer opens every PNG and checks each item below where it applies.
3. File: one table, a row per finding: file, crop (the element, or `x,y,w,h`), finding, fix.

## The list

| # | Item | Where it shows | A defect looks like |
| --- | --- | --- | --- |
| 1 | Spacing between a device's name, its kind badge and its address | `devices*`, `long-name-row`, `scanning-nearby` | the badge touching the name; the address line cramped against the name or far below it |
| 2 | Truncation ends in an ellipsis | `long-name-row`, `devices*` at 900, `details-long-name` (the title) | a name cut without `...`, wrapped mid-word, or pushing its cell wider than its column |
| 3 | Column alignment within each card | `devices*`, `scanning-nearby` | Status, Battery, Signal or the buttons of two rows of one card at different x |
| 4 | No overlap or clipping | every state; `details-*` inside the drawer, `details-closed` for the list after it | text under a button, a badge over an address, a drawer row clipped, the list shifted after the drawer closed; the panel over a column at 1280 or 2000, where it sits beside the table (it overlays the stacked list at 900 alone) |
| 5 | No horizontal scroll | every state at 900 | a scrollbar at the bottom of the frame; a column cut at the right edge |
| 6 | Empty states centred | `service-*`, `bluez-missing`, `no-adapter`, `empty-list`, `search-no-match` | the icon, the title and the buttons off the frame's centre line |
| 7 | Button sizes consistent | `devices*`, `details-*`, `scanning-bar`, `external-scan`, `confirm-dialog`, `name-dialog`, `pairing-*`, `admin-access-alert` | a Connect taller than a Pair; a kebab misaligned with the button beside it |
| 8 | Focus rings visible | `keyboard-focus`, `details-closed` | no ring on the focused control; a ring clipped by its cell |
| 9 | Contrast in both themes | every `*-dark` beside its `*-light` | subtle text unreadable; a badge, alert or code whose colours did not change with the theme |
| 10 | One width for the main action buttons, one x for the two cards' Status headers | the buttons: `devices*`, `scanning-nearby`, `details-open` at 1280 and 2000; the Status headers: `devices*`, `scanning-nearby` at 1280 and 2000 and `details-open` at 2000 (beside the open panel at 1280 the paired table's Battery column takes its room first) | a Pair narrower than a Disconnect; the buttons' left edges ragged down a card or between the cards; one card's Status header left or right of the other's |
