# Surface examples

**Read a web page.** Check `status` for the browser component. Match the paired profile and account before claiming an authorized tab. Prefer a fresh page snapshot and element references. Stop on a mismatch. After a timeout, check whether a submission succeeded before repeating it.

**Choose a file.** Switch to the desktop surface for browser chrome, permission dialogs and native pickers. Confirm the specific app, window and focused field. Reacquire the page after the picker closes. Never transfer coordinates between surfaces.

**Check an Android browser.** Check phone status and discover devices without a session selector. Connect with one identifier, then use `observe` on that session. Follow current available actions. Use the latest AppShot ID for changes and pair pointer coordinates with the exact producing snapshot. Refresh after screen changes and discard disconnected sessions. A result of `backend=none` means no action occurred.
