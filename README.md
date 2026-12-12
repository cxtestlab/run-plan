# CX Testlab: run a test plan

Runs a CX Testlab test plan from a GitHub workflow and fails the job when the plan does not pass. Each run places real test calls into your IVR or voice AI agent, waits for the result, asks for Assess with AI so outcome checks are decided, and writes one row per scenario to the job summary.

Pipeline runs come with the Team and Enterprise plans.

## Setup

1. In CX Testlab, open **Administration › API tokens** and create a token with **Read, write & run calls** access.
2. In your repository, open **Settings › Secrets and variables › Actions**. Save the token as the secret `TESTLAB_TOKEN`, and your workspace address as the variable `TESTLAB_URL`.
3. Copy the test plan's ID from its address in the portal.

```yaml
name: Voice regression
on:
  workflow_dispatch: {}
  schedule:
    - cron: "17 6 * * 1-5"
concurrency:
  group: voice-regression
  cancel-in-progress: false
jobs:
  test-calls:
    runs-on: ubuntu-latest
    timeout-minutes: 60
    steps:
      - id: testlab
        uses: cxtestlab/run-plan@v1
        with:
          workspace-url: ${{ vars.TESTLAB_URL }}
          token: ${{ secrets.TESTLAB_TOKEN }}
          plan: <plan ID>
      - if: always()
        env:
          VERDICT: ${{ steps.testlab.outputs.verdict }}
          RUN_URL: ${{ steps.testlab.outputs.run-url }}
        run: echo "Result $VERDICT: $RUN_URL"
```

## Inputs

| Input | Default | What it does |
|---|---|---|
| `workspace-url` | required | Your workspace address |
| `token` | required | An API token with run access, from a secret |
| `plan` | required | The test plan ID |
| `scenarios` | all | Only these scenarios, counting from 0, for example `0,2` |
| `test-record` | none | A test data record (name or ID) that fills the plan's values |
| `collection` | none | Runs the plan once per record of this test data collection, one call at a time |
| `wait` | `true` | `false` starts the run and finishes the step straight away |
| `fail-on` | `fail,inconclusive,not_evaluated` | The results that fail the job |
| `timeout-minutes` | 20 | How long to wait; for a collection, 20 per record |
| `key-scope` | none | A different value for each use of the action that runs the same plan in one job, and per matrix leg, for example `${{ matrix.region }}` |

## Results

- **Outputs:** `run-id`, `run-url` and `verdict`:
  - `pass`, `fail`, `inconclusive` or `not_evaluated` when the run finished;
  - `started` when `wait` is `false`;
  - `stopped`, `failed` or `error` when the run did not finish or its results could not be read;
  - empty if the step failed before a run started.
- **Exit:** the step fails when a result listed in `fail-on` comes back, when the run is stopped, or on an error. A scenario that never got a result always fails it. For a `collection`, `fail-on` uses `fail` and `inconclusive`; a collection has no separate `not_evaluated` count.
- **Job summary:** one row per scenario with its result and a link to the run.

## Limits

- Every run is a real call and counts towards the workspace's hourly call limit. The workspace's calling switch and allowed numbers apply.
- A retried request within one attempt of a job never starts a second run. Re-running the job starts a new one. Using the action twice in one job for the same plan, or in matrix legs, needs a different `key-scope` each time; without it, the second start returns the first run instead of placing a new call.
- The token never appears in logs, outputs or the summary. Transcript text is not printed.
- The runner needs Node 20 or later. GitHub-hosted runners have it.

## Upgrades

Use the major tag (`@v1`) to get fixes. A new major version changes inputs or outputs, and its release notes say what to change. Pin a full commit SHA if your policy requires it.

## License

MIT. See [LICENSE](LICENSE).
