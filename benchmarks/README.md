# Phase 2 · experimental GitHub Action and pilot

The composite Action invokes the ShardStack npm dependency installed in the project. Pin shardstack 0.4.0 or later in the project lockfile. Use a Linux runner with Bash, Node >=22.18, local Docker and any provider and browser prerequisites. The same CLI works directly on a workstation, physical host, VPS or VM.

For a checkout containing the Action and a project in my-app:

```yaml
- uses: actions/checkout@v4
- uses: actions/setup-node@v4
  with:
    node-version: '24.11.0'
- uses: ./
  id: tests
  with:
    working-directory: my-app
    install: 'true'
    shards: '2'
    files: items-a.spec.mjs,items-b.spec.mjs
```

Consumer repositories can replace ./ with the Action repository pinned to its reviewed commit SHA. Set install to false (default) when dependencies are already installed. Set out-dir to match custom project output directories. The CLI owns execution, resource cleanup and exit codes. The adapter forwards termination signals and reads only the run ID printed by this invocation. The CLI's standard startup cleanup still applies. Use dedicated, disposable runner accounts for benchmarks. On forced termination verify remaining processes, ports, containers, networks and volumes before reuse.

The Job Summary includes counts, shard state, elapsed time through test completion, test step time, port conflicts and cleanup. A shard failure can still yield a report. The workflow uploads numeric metrics and status only. Raw summary and HTML paths are available as outputs for trusted consumers. Reports may include private test data.

## Reference pilot

The manual experimental workflow runs the same two MariaDB specs in one two-shard job or two one-shard Matrix jobs. Each spec writes the same unique slug and one deletes rows. A shared database violates this fixture's contract. Use this fixture only for isolation and integration checks. The Matrix baseline here also uses the CLI and measures job topology. Measure native Matrix separately on real project adapters.

GitHub requires the workflow_dispatch definition on the default branch to register the launch control. Until then use the local fixture below. The self-hosted option requires already approved, dedicated runners carrying the shardstack-benchmark label, two independent hosts for concurrent Matrix jobs. Standard hosted Linux uses its supplied environment. Record actual CPU, RAM, disk and runner image at execution. Run only after budget approval.

From a disposable checkout, copy benchmarks/package.json and benchmarks/package-lock.json to examples/node-mariadb, then run:

```sh
cd examples/node-mariadb
npm ci --ignore-scripts --no-audit --no-fund
node ../../benchmarks/sample.mjs /tmp/pilot-1.json node_modules/.bin/shardstack run --shards 2
```

Use a fresh metrics path for each trial. The optional sample-host input uses the same sampler around the Action. It reads Linux host CPU busy time and used RAM every 500 ms. These include other host activity. Run on idle, dedicated hosts. Short spikes may fall between samples. Capture setup, dependency install, image pull and artifact times separately using job step timestamps.

## Project comparison protocol

The primary workload consists of four fixed Playwright checks across three groups (two API checks, a shopping cart and an admin login). The secondary project is limited to one eight-shard npm integration smoke run. Keep its results separate.

| ID | Host | Execution | Isolation |
|---:|---|---|---|
| 1 | Local CLI | Serial | One disposable stack |
| 2 | Local CLI | Three native workers | Shared disposable stack |
| 3 | Local CLI | Three ShardStack groups | One stack per group |
| 4 | Three existing KVM runners | Three-job Matrix | One stack per job |
| 5 | One existing KVM runner | Three native workers | Shared disposable stack |
| 6 | One existing KVM runner | Three ShardStack groups | One stack per group |
| 7 | Dedicated physical runner | Three native workers | Shared disposable stack |
| 8 | Dedicated physical runner | Three ShardStack groups | One stack per group |
| 9 | Standard GitHub-hosted Linux | Three-job Matrix | One stack per job |
| 10 | Standard GitHub-hosted Linux | Three native workers | Shared disposable stack |
| 11 | Standard GitHub-hosted Linux | Three ShardStack groups | One stack per group |

Use #4 as the primary architecture reference. Record aggregate capacity separately (three 4-vCPU / 4-GB VMs versus one 4-vCPU / 4-GB VM). Report the actual allocation on hosted runners. Keep the original full CI timings as historical data. The pilot should dispatch the same three groups across three jobs. On local hardware add an isolation-matched control that starts three independent Compose stacks concurrently. Record actual runner assignments and overlap. Compare setup, application readiness, test execution and teardown separately. Use the same source commit, dependency locks, image digests, Node, browser, fixtures and test identities for paired runs.

Three groups saturate this pilot. Before measuring four or eight shards, freeze a new suite with at least that many independent groups, then rerun the three-shard reference on that same suite. Only expand when useful work dominates startup or when a scaling limit needs investigation.

Start with one unscored warm-up and three alternating measured repetitions. Keep cold and warm results separate. Extend only overlapping or unstable cases after approval. Report median, min–max and sample count. Include failure, flaky, skip, missing, duplicate, conflict and cleanup counts. Reject coverage differences and unverified isolation. Track configuration steps, required labels, secrets and maintenance separately.

Use workflow start-to-end and summed job durations independently. For overlapping shards use the union of actual test intervals, never a sum of simultaneous durations. Record each runner's mean and peak, align samples before aggregating concurrent peaks, and obtain billed usage and applicable plan rates from the account. Leave unobserved costs unknown.
