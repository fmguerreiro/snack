# Snack

Snack verifies backend, UI, and CLI changes in projects written in any language. Give an agent a repeatable check, then compare receipts from before and after its change instead of taking “done” on faith.

For example, this runs a native CLI check against two revisions and compares the receipts. The commands simulate a change from `old` to `ready`; replace them with your project's command and revision identifiers.

```sh
snack exec --check 'Greeting is ready' --revision before --expect-exit 0 --expect-stdout ready -- sh -c 'printf old'
snack exec --check 'Greeting is ready' --revision after --expect-exit 0 --expect-stdout ready -- sh -c 'printf ready'
```

The first check fails and the second passes. Copy the `receipt` path from each command's JSON output, then run `snack diff BEFORE_RECEIPT AFTER_RECEIPT`. `snack report RECEIPT` displays one receipt; `snack diff` compares receipts for the same check and exits `2` if they are unverified or incompatible. Checks exit `0` for pass, `1` for fail, and `2` for unverified.

## Install

From a cloned Snack repository with Node.js 22.13 or later:

```sh
npm ci
npm install --global .
```

Chromium is only needed for browser commands. Install it with `snack install-browser`, or `snack install-browser --with-deps` on Linux when system libraries are missing.

Download the `snack-<platform>-<arch>` artifact from a successful [Standalone archives run](https://github.com/fmguerreiro/snack/actions/workflows/standalone.yml). Inside it, extract the `.tar.gz` and run `snack/snack`. The launcher does not require Node.js or npm. To run it by name, add the extracted `snack` directory to your `PATH`. Linux archives require glibc; they do not run on stock Alpine Linux. For browser checks, run `snack/snack install-browser` after extraction.

To build an archive locally, use an official Node.js binary distribution and run `npm run package:standalone`. The output directory defaults to `dist/`; override it with `npm run package:standalone -- outputDir`.

## Check a change

Native checks accept `--check NAME`, `--revision ID`, and optional `--out DIR`. The revision is supplied by you; Snack does not verify that it identifies the running build.

- `snack http METHOD URL --check NAME --revision ID --expect-status CODE` checks an HTTP response. Redirects are not followed; the timeout defaults to 5,000 ms and can be changed with `--timeout-ms MS`. Use `--body-json JSON` to send a JSON body, `--expect-json JSON` to compare the response structurally, and `--header 'Name: value'` for headers; `--header` can be repeated. For JSON comparisons, encode integers outside JavaScript's safe range as strings.
- `snack sql DATABASE --query QUERY --expect-json JSON --check NAME --revision ID` checks the result of a read-only SQLite query. Expected JSON is an array of row objects, such as `'[{"id":1}]'`; rows are compared in order, so use `ORDER BY` when order matters.
- `snack exec --check NAME --revision ID --expect-exit N [--expect-stdout TEXT] [--expect-stderr TEXT] -- COMMAND [ARGS...]` checks an exit code and optional literal output substrings.
- `snack run --check NAME --revision ID [--out DIR] -- COMMAND [ARGS...]` runs an existing verifier. Exit `0` means pass, `1` means fail, and other exits, signals, or launch failures mean unverified.

`snack init` installs `.agents/skills/snack-verify/SKILL.md` for agents without overwriting an existing file.

Only run trusted code. Snack does not sandbox it. Add `.snack/` to your app's `.gitignore` and check arguments, receipts, logs, and screenshots for secrets before sharing; receipts can include actual and expected values.

<details>
<summary>Browser proofs</summary>

Install Chromium, then start a session with `snack up http://localhost:3000/settings --headed`. Snack opens an isolated browser without your usual cookies or logins. Have the app return its build ID in the `X-Snack-Revision` response header or a `<meta name="snack-revision" content="…">` tag.

Save a proof as `proof.yaml`:

```yaml
steps:
  - click: 'button:has-text("Save")'
  - expectVisible:
      selector: '[role="status"]'
  - expectText:
      selector: '[role="status"]'
      equals: Settings saved
      name: settings confirmation
```

Run `snack prove ./proof.yaml --revision "$BUILD_ID"` in another terminal, with `BUILD_ID` set to the expected build. YAML steps also support `fill: {selector, value}`, `press: {selector, key}`, and `reload: true`. `expectText` takes `selector`, `equals`, and optional `name`; `expectVisible` takes `selector` and optional `equals` and `name`, with `equals` defaulting to `true`. Proofs allow up to 30 steps. Snack validates the steps and checks the real page's revision during the proof. A missing or mismatched revision gives `unverified`.

JavaScript proofs remain supported. Export `async function prove({ page, check })` from an `.mjs` file and call `check(name, actual, expected)` for each assertion. Restart `snack up` after editing the proof or its imports. Proofs run as a fresh visitor and save assertions, browser events, and a screenshot if available.

Use `snack snapshot` to inspect the accessibility tree, `snack click 'button:has-text("Save")'` to interact, `snack console --errors` to inspect errors, and `snack screenshot` to capture the page. Screenshots go in `.snack/browser/screenshots/` by default. Run `snack down` when finished and `snack help` for all commands.

`snack up http://localhost:3000 -- npm run dev` starts a foreground server and waits for it to respond. `snack down` stops that process, which must manage its own children. If the session is busy, wait or interrupt `up` with Ctrl+C.

Session files live in `.snack/browser/` at the Git worktree root or in the current directory outside Git. To override it, set `SNACK_DIR` to the same absolute path in both terminals. After a crash, confirm that `up` and its server have stopped before removing only the `browser-session` directory.

`snack reset` clears the current origin's local and session storage and reloads the page. It leaves cookies, IndexedDB, and server data intact. `snack doctor` checks the loaded build and whether the last proof still applies. Snack reads the live revision from a separate visit to the start page or from a plain-text endpoint set with `up --revision-url /build-id`.

For subjective checks, `snack judge ./copy.mjs --revision "$BUILD_ID"` calls your module's `collect({ page, artifactDir })` for JSON evidence, then `judge({ evidence, revision })` for `{ verdict, reason }`. Your module chooses the evaluator and any credentials.

</details>

<details>
<summary>Verifier contract</summary>

`run` uses your working directory and environment, with no shell and closed standard input. Your verifier manages services, timeouts, and any background processes. Write extra evidence to `SNACK_ARTIFACT_DIR` and finish writing before exiting. Use `--out` to change the run directory.

Snack publishes a receipt only after the verifier finishes. Invalid arguments or file errors exit `2` without a completed receipt. Interruptions can leave partial files.

</details>

## Why Snack exists

The original [`snack.ts`](https://github.com/workos/beyond-done/blob/51a1e36698f5b53acd5deb4acc237b941c9a06ef/lab/snack.ts) was written by Nick Nisi for [Beyond “Done”](https://github.com/workos/beyond-done), a WorkOS workshop by Nick Nisi and Zack Proser. It let coding agents verify fixes in the workshop's Midnight Snack Lab app. This standalone version brings the same workflow to your own projects.
