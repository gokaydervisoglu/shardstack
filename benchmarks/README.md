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

| Mode | Execution | Isolation | Eligible hosts |
|---|---|---|---|
| A | One Playwright worker | One disposable stack | Local, self-hosted, hosted |
| B | Two Playwright workers | Shared stack, separate fixtures | Local, self-hosted, hosted |
| C | Two Matrix jobs, one file per job | Independent stack per job | Self-hosted, hosted |
| D | Two CLI shards on one physical host | Two independent stacks | Physical local and self-hosted |
| E | Two CLI shards in one existing KVM guest | Two independent stacks | Self-hosted KVM |
| F | Two native workers in the same guest | Same fixture policy as B | Self-hosted KVM |

Record a single hosted runner with two CLI shards as hosted single-runner, without assuming physical or KVM hardware. A standard two-job hosted Matrix normally has a different aggregate budget. Keep separate groups. For matched budgets compare one 8-vCPU/16-GiB runner against two 4-vCPU/8-GiB runners, with equal storage and identical image digests. Pin the commit, test IDs, project, dependency lock, Node and browser versions. Compare B/F to D/E with per-worker isolated stacks as a second control where supported. Split setup, build, test and teardown time to quantify isolation overhead.

Start with one unscored warm-up and three alternating measured repetitions. Keep cold and warm results separate. Extend only overlapping or unstable cases after approval. Report median, min–max and sample count. Include failure, flaky, skip, missing, duplicate, conflict and cleanup counts. Reject coverage differences and unverified isolation. Track configuration steps, required labels, secrets and maintenance separately.

Use workflow start-to-end and summed job durations independently. For overlapping shards use the union of actual test intervals, never a sum of simultaneous durations. Record each runner's mean and peak, align samples before aggregating concurrent peaks, and obtain billed usage and applicable plan rates from the account. Leave unobserved costs unknown.
