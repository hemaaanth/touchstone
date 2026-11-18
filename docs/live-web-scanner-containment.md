# Touchstone live Web containment

The November 17 freeze root cause is **unknown**. The journal ends during prepass.
The last memory sample showed 17.85 GiB available, 2.3% swap use and low memory
pressure. Strix reported a model connection failure. The saved evidence does
not establish that the main agent started, that a host escape occurred or
what made the desktop unresponsive.

## Deploy and roll back

1. Keep Touchstone stopped on the desktop. Preserve the private forensic
   directory and existing run records.
2. Review this patch and run the focused tests with no provider credentials.
   Stage the patch in an isolated checkout. The expected live Web prepass
   reports all four engines unavailable. Daytona errors appear as
   `exec-unavailable`. An unsupported call or an unavailable remote backend
   returns a failed result.
3. Keep live use paused while the remaining execution paths are reviewed.
   If the patch needs to be reverted, leave the service stopped. A rollback
   to the incident revision restores the socket mount and bridge network path.
   Keep the run data and forensic files when replacing the code.

## Remaining verification

The live Web scanners remain disabled. The patch removes their launch and
the timestamp-based Strix cleanup. It adds no scanner daemon or VM. In the
remaining code, `wrap.mjs` removes named workloads on timeout, but ordinary
Docker client errors can bypass that cleanup. Direct Docker calls in
`live.mjs` and `reach-confine.mjs` still need a lifecycle audit. Daytona's
tool watchdog and machine records predate this patch. The tests for those
records use a simulated provider. Other packs and Docker helpers can still
run locally on their own paths.

A future isolated service needs independent enforcement of RAM, swap, CPU,
tasks, storage and network concurrency at workload and environment levels.
Its owner must record exact resource IDs before accepting work, reconcile
pending creation and deletion after restart, and verify cleanup before
releasing capacity. The acceptance test must check resource inventories for
success, failure, timeout, cancellation during creation and owner restart.
It must also confirm that stopping one run leaves a second run intact.
Require network-level egress enforcement and verify every redirect
destination. Test loopback, LAN and DNS changes, and check that chunked and
compressed responses hit a streaming byte limit. Use inert fixtures in a
disposable environment for these checks.

## Diagnose a future hang

- Collect off-host evidence before a controlled test. Use a second device
  on a trusted network to record a periodic SSH heartbeat and stream kernel
  and user-session logs. Record time, boot ID and the active workload IDs
  with every sample.
- During a freeze, check whether SSH runs a small command, whether a local
  text console responds and whether the graphical session receives input.
  Working SSH with a frozen desktop narrows the investigation to the local
  graphics or input path. SSH loss also fits network failure or severe
  contention. Use a preconfigured serial console or other out-of-band
  channel, if available, to distinguish those cases from a kernel lockup.
- Sample CPU, memory and I/O PSI globally and in the workload cgroups. Record
  CPU use and throttling, runnable and uninterruptible tasks, PID counts and
  limits, memory and swap counters, disk pressure, socket counts, connection
  tracking and bridge or multicast errors.
- Capture blocked-task stacks and kernel/GPU logs through the surviving
  channel. If already available, use a kernel task dump and collect retained
  previous-boot journal and pstore records after restart. Preserve timestamps
  and record which channels stopped first so a failed network probe cannot
  be mistaken for a kernel failure.
