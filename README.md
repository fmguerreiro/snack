# Snack

Snack lets you reproduce bugs in Chromium from the command line. To verify a fix, run a browser check with `snack prove` or an existing test command with `snack run`. Both save a receipt with the check, build ID, and verdict so you can compare results before and after the fix.

For example, if clicking **Save** does nothing, capture the page and any browser errors from your terminal:

```sh
# Terminal 1: leave this running while your app is up
snack up http://localhost:3000/settings --headed

# Terminal 2: from the same app directory
snack click 'button:has-text("Save")'
snack console --errors
snack screenshot
snack down
```

Snack opens an isolated browser without your usual cookies or logins. Screenshots go in `.snack/browser/screenshots/` by default. Use `snack snapshot` to inspect the page’s accessibility tree and `snack help` for all commands.

## Why Snack exists

The original [`snack.ts`](https://github.com/workos/beyond-done/blob/51a1e36698f5b53acd5deb4acc237b941c9a06ef/lab/snack.ts) was written by Nick Nisi for [Beyond “Done”](https://github.com/workos/beyond-done), a WorkOS workshop by Nick Nisi and Zack Proser. It let coding agents verify fixes in the workshop’s Midnight Snack Lab app. This standalone version brings the same workflow to your own projects: give an agent a repeatable check and ask for a receipt instead of taking “done” on faith.

## Install

From the cloned Snack repository with Node.js 22 or later:

```sh
npm ci
npx playwright install chromium
npm install --global .
```

Skip Chromium if you only use `snack run`. On Linux, use `npx playwright install --with-deps chromium` if system libraries are missing.

## Prove browser behavior

To check that Save shows a confirmation, save this as `proof.mjs` in your app:

```js
export async function prove({ page, check }) {
  await page.getByRole('button', { name: 'Save' }).click();
  const confirmation = page.getByRole('status');
  await confirmation.waitFor({ state: 'visible' });
  check('settings confirmation', await confirmation.innerText(), 'Settings saved');
}
```

Have the app return its build ID in the `X-Snack-Revision` response header or a `<meta name="snack-revision" content="…">` tag. Start `snack up` on the settings page, then run this in another terminal with `BUILD_ID` set to the build you expect:

```sh
snack prove ./proof.mjs --revision "$BUILD_ID"
```

Snack runs the check as a fresh visitor and saves a receipt with the assertions, browser events, and a screenshot if available. A missing or mismatched build ID gives `unverified`. Restart `snack up` after editing the proof or its imports.

## Run an existing verifier

```sh
snack run --check 'The CLI starts its workers' --revision 'installed-build-42' -- omp --smoke-test
```

Replace `omp --smoke-test` with your own command. Unlike `prove`, `run` records the revision you supply without checking it. It prints the verdict and path to `receipt.json` as JSON and saves separate output and error logs under `.snack/runs/`.

| Verifier result | Verdict | Snack exit |
| --- | --- | --- |
| Exit `0` | `pass` | `0` |
| Exit `1` | `fail` | `1` |
| Other exit, signal, or launch failure | `unverified` | `2` |

Reserve exit `1` for failed assertions. Return `2` for setup errors so they don’t look like failed checks.

Only run trusted code. Snack doesn’t sandbox it. Add `.snack/` to your app’s `.gitignore` and check arguments, logs, and screenshots for secrets before sharing.

<details>
<summary>Browser sessions and custom checks</summary>

`snack up http://localhost:3000 -- npm run dev` starts a foreground server and waits for it to respond. `snack down` stops that process, which must manage its own children. If the session is busy, wait or interrupt `up` with Ctrl+C.

Session files live in `.snack/browser/` at the Git worktree root or in the current directory outside Git. To override it, set `SNACK_DIR` to the same absolute path in both terminals. After a crash, confirm that `up` and its server have stopped before removing only the `browser-session` directory.

`snack reset` clears the current origin’s local and session storage and reloads the page. It leaves cookies, IndexedDB, and server data intact.

`snack doctor` checks the loaded build and whether the last proof still applies. Snack reads the live revision from a separate visit to the start page or from a plain-text endpoint set with `up --revision-url /build-id`.

For subjective checks, `snack judge ./copy.mjs --revision "$BUILD_ID"` calls your module’s `collect({ page, artifactDir })` for JSON evidence, then `judge({ evidence, revision })` for `{ verdict, reason }`. Your module chooses the evaluator and any credentials.

</details>

<details>
<summary>Verifier contract</summary>

`run` uses your working directory and environment, with no shell and closed standard input. Your verifier manages services, timeouts, and any background processes. Write extra evidence to `SNACK_ARTIFACT_DIR` and finish writing before exiting. Use `--out` to change the run directory.

Snack publishes a receipt only after the verifier finishes. Invalid arguments or file errors exit `2` without a completed receipt. Interruptions can leave partial files.

</details>
