# Snack

Snack runs your repository’s verifier and saves its result, logs, and artifacts. Use the same command around a Playwright check, a terminal smoke test, or a database assertion. The verifier still decides what to check and how to run it.

## Run a check

Requires Node.js 22 or later. From the cloned Snack checkout, run `npm install --global .` to install the `snack` command. For a one-off run, use `node /path/to/snack/snack.mjs` instead.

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
