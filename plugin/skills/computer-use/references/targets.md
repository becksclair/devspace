# Surface examples

**Read a web page.** Check `status` for the browser component. Match the paired profile and account, then use an authorized tab. Prefer a fresh page snapshot and element references. Stop if the profile mismatches or the user takes over.

**Choose a file in a native picker.** Switch to the desktop surface for browser chrome, OS dialogs and native windows. Confirm the app, window and focus. Reacquire the page after the picker closes. Coordinates from the page do not transfer to the desktop.

**Check an Android browser.** Use the phone surface even for a web page on the device. Check phone status and discover devices before connecting with one selector. Use `observe` on the selected session. Follow current available actions and pair any input with the required observation IDs. Discard stale frames and disconnected sessions. Verify the screen and focused field before typing.
