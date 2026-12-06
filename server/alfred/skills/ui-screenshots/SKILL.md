---
name: ui-screenshots
description: Use when a change affects something people see (a page, a window, an artifact): take before and after screenshots with the headless browser and look at them.
---

# Before and after screenshots

A headless Chromium is installed in your box, with the `alfred-screenshot` helper:

```sh
alfred-screenshot <url> <out.png> [--width 1280] [--height 800] [--wait 500] [--full]
```

1. **Serve the page locally.** For a static page, run `python3 -m http.server 8930 --directory <dir> &`.
   For the app's UI pages under `app/ui`, serve that folder the same way. Use a port
   that is not in use: `ss -ltn` shows which ones are.
2. **Before**: on the starting commit (`git stash` or a `git worktree`), take
   `before.png` of each state the change touches.
3. **After**: take the same shots with the same sizes on your change.
4. **Look at both** with read_image. Check layout, overflow, contrast, text that is cut
   off, and the narrow width as well (`--width 420`) when the page is used on a phone.
5. Keep the shots in `/tmp`, not in the repository. In the receipt, describe what you
   compared and what you saw.

Only local pages and public websites are reachable: the firewall refuses private
addresses. The browser holds no logins.
