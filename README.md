# Snack

Snack drives an isolated Chromium browser, runs repository-owned checks, and saves evidence. Use browser commands to reproduce a problem and capture what happened. Use `prove` for browser assertions or `run` for an existing verifier.

## Install

Requires Node.js 22 or later. From the cloned Snack checkout, run:

```sh
npm ci
npx playwright install chromium
npm install --global .
```

Only browser commands need Chromium. On Linux, use `npx playwright install --with-deps chromium` if the browser's system libraries are missing.

## Drive an app

Run from the app's worktree. Start its server as usual, then leave `up` running in one terminal:

```sh
snack up http://localhost:3000
```

Or give Snack a foreground server command: `snack up http://localhost:3000 -- npm run dev`. It waits for the app to answer and stops the process it launched on `down`. That process must manage any children it starts. Use `--headed` to see the window. Snack opens its own browser without your normal browser's cookies or sign-in state.

From another terminal in the same worktree:

```sh
snack snapshot
snack screenshot
snack down
```

| Command | What it does |
| --- | --- |
| `up`, `down`, `doctor` | Open or stop the session; check the loaded build and see whether the last proof still applies. |
| `goto <url>`, `reload` | Navigate the session's page. Relative URLs work with `goto`. |
| `fill <selector> <value>`, `click <selector>`, `press <selector> <key>` | Interact using Playwright selectors and key names. |
| `join <field-selector> <value> <submit-selector>` | Fill one field and click its submit control. The selectors come from your app, not the waitlist. |
| `snapshot [selector]`, `screenshot [path]` | Read the accessibility tree or capture a full-page image. |
| `storage`, `reset [--dry-run]` | Read or clear the current origin's local and session storage. `reset` reloads the page but does not clear cookies, IndexedDB, or server data. |
| `console [--errors]`, `network` | Read recent browser messages and response or failed-request metadata. No request headers or bodies. |
| `eval <expression>` | Evaluate JavaScript on the current page. Prefer browser interactions for reproducing user behavior. |
| `prove`, `judge` | Run assertions or evaluate captured evidence in a fresh visitor context. |

Use `snack help <command>` for syntax. The browser session and evidence live under `.snack/browser/` at the Git worktree root, or in the current directory outside Git. Set `SNACK_DIR` to the same absolute path in both terminals to use a different directory. Commands run one at a time. If `down` reports a busy session, wait for the command or interrupt the foreground `up` with Ctrl+C.

After a hard kill or shutdown timeout, verify that the old `up` process and any server it started are gone before removing the `browser-session` reservation directory inside `SNACK_DIR`. Keep the evidence directory.

## Prove browser behavior

Set `X-Snack-Revision` on the app's document response or include `<meta name="snack-revision" content="…">` in the page. Snack compares the loaded page to the revision you ask to verify. For the live value, it loads the start page in a separate context or reads the plain-text build identifier from `up --revision-url /build-id`. Missing or changed identity means `unverified`. An app does not need a build marker to use the interactive commands.

Put assertions in an ES module in your repository. For example, if your settings page requires confirmation after Save:

```js
export async function prove({ page, check }) {
  await page.getByRole('button', { name: 'Save' }).click();
  const confirmation = page.getByRole('status');
  await confirmation.waitFor({ state: 'visible' });
  check('settings confirmation', await confirmation.innerText(), 'Settings saved');
}
```

Run `snack prove ./proof.mjs --revision "$BUILD_ID"`. Each attempt saves a receipt with its checks, browser events, and the screenshot path if Chromium captured one. Proof scripts can write more files to `artifactDir`. `doctor` distinguishes build readiness from the outcome of the last proof. For a fix, keep evidence from the same verifier on a broken and corrected build.

Stop and restart `up` after changing a verifier or one of its imports. Snack loads those modules once per session.

For copy or other criteria that aren't exact assertions, run `snack judge ./copy.mjs --revision "$BUILD_ID"`. The module exports `collect({ page, artifactDir })`, which returns JSON evidence, and `judge({ evidence, revision })`, which evaluates it against your rubric and returns `{ verdict, reason }`. The verdict must be `pass`, `fail`, or `unverified`. The module chooses the evaluator and credentials, if any; Snack doesn't send page content to a service on its own. Keep judgment separate from deterministic assertions.

The command surface follows [WorkOS's Beyond Done workshop](https://github.com/workos/beyond-done/blob/51a1e36698f5b53acd5deb4acc237b941c9a06ef/lab/snack.ts). The workshop's injected bugs and bundled waitlist solution are lesson fixtures, not options for your apps.

## Run an existing verifier

From the repository you want to verify:

```sh
snack run --check 'The CLI starts its workers' --revision 'installed-build-42' -- omp --smoke-test
```

Use the identity of the build the verifier actually tested for `--revision`. Snack records the value you supply; it does not inspect the server, binary, or dirty files to confirm that identity. For a fix, run the same verifier against the broken and fixed builds and keep both receipts.

Snack prints one JSON object with the verdict and the path to `receipt.json`. Each attempt gets a separate directory under `.snack/runs/` (override it with `--out`). The receipt records the check name, revision, working directory, command, timestamps, verifier result, and paths to the captured logs and `artifacts/` directory. Write screenshots, traces, or sanitized request and response excerpts to the directory named by `SNACK_ARTIFACT_DIR` in the verifier’s environment. Do not expect Snack to create or validate those files.

## Verifier contract

The verifier runs in the caller’s directory with the caller’s environment, closed standard input, and output redirected to separate log files. Snack passes arguments directly, without a shell. Start and seed any required services before invoking Snack, or let the verifier do it. Set any timeout in the verifier and wait for its evidence writers before it exits.

| Verifier outcome | Snack verdict | Snack exit |
| --- | --- | --- |
| Exit `0`: assertions passed | `pass` | `0` |
| Exit `1`: an assertion failed | `fail` | `1` |
| Other exit, signal reported by the operating system, or launch failure | `unverified` | `2` |

If your verifier uses exit `1` for setup errors, wrap it so it returns `1` only for a failed check and `2` when it could not run the check. An invalid invocation or a failure writing the run files exits `2` without a completed receipt. Interrupting Snack can leave logs or temporary files. Snack only publishes a receipt after the verifier finishes and does not manage background processes.

Only run commands you trust. Snack is not a sandbox, and command arguments and logs can contain secrets. Keep `.snack/` out of version control in consuming repositories, and review receipts and artifacts before sharing them.

Run Snack’s tests with `npm test`.
