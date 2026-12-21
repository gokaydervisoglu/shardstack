# Local CLI reference · 2026-12-21

Fixture at 0cc460d, published shardstack 0.4.0, Playwright 1.66.1, Node 24.11.0, Linux, 20 logical CPUs, 38.9 GiB RAM. The local host reported no virtualization. MariaDB 11.4 was cached (digest sha256:a106fece95d9c406df814614fb6c7922df0687a04b38810c794223e12758eca0). Lock SHA-256 32abaff1ce297bcb6a1fffb65d7cccb69a63ee7f55df0d27e068566743a0d25c.

One untimed-for-ranking warm-up took 10.30 s. Each measured run used two isolated shards and both tests passed. The dependency install took about two seconds once, outside the trials.

| Trial | Wall s | CLI summary s | Test window s | CPU mean / peak % | RAM mean / peak MiB | Samples |
|---|---:|---:|---:|---:|---:|---:|
| 1 | 7.92 | 7.397 | 0.916 | 101.3 / 547.4 | 262.1 / 1357.2 | 13 |
| 2 | 8.38 | 7.850 | 1.996 | 112.5 / 427.9 | 262.6 / 1014.3 | 13 |
| 3 | 8.37 | 7.846 | 1.989 | 114.0 / 422.5 | 275.9 / 994.4 | 14 |

Wall median 8.37 s, range 7.92–8.38 s. The test window spans earliest test start through latest test end, including any gaps. The union of test intervals was 0.916, 1.729 and 1.741 s respectively. The last two trials had no overlap between test intervals. The rest includes discovery, orchestration, database startup, migration, seed, app startup, cleanup and reporting.

```text
CLI wall time      ░ other work   █ test window    ~0.25 s per cell
1  ░░░░░░░░░░░░░░░░░░░░░░░░░░░░████      7.92 s
2  ░░░░░░░░░░░░░░░░░░░░░░░░░░████████    8.38 s
3  ░░░░░░░░░░░░░░░░░░░░░░░░░░████████    8.37 s
```

GNU time measured command wall time. The published monitor sampled JSONL every 500 ms. Values above sum two shards per complete frame, using process-tree RSS and cached Docker samples (roughly three-second refresh). CPU can exceed 100%. These are approximate, workload-scoped samples, distinct from the Linux host sampler used in future paired trials. All six shard cleanups reported done, no conflicts were observed and a final monitor snapshot showed zero leftovers. The single local Action smoke run passed both tests. CI billing and architecture rankings require paired trials.
