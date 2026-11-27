// Local Docker runner with named-container cleanup on timeout or CLI error.
// Kept zero-dependency (only node:child_process) so confined/sealed modules
// can import it without pulling in remote-execution or provider graphs.
import { execFile } from "node:child_process";

// Run one `docker run` argv on local Docker. When `name` is set, a timeout or
// client/daemon error (killed process, maxBuffer overflow, exit 125) removes
// that container and waits for `docker rm -f` before resolving.
export function runLocalDocker(args, { timeoutMs = 180_000, maxBuffer = 64 * 1024 * 1024, stream = null, name = null } = {}) {
  return new Promise((resolve) => {
    // With a name, a timeout removes the container, and the client then exits
    // by itself. The client is not killed at timeoutMs: a client killed
    // during create leaves the daemon to create a container after every
    // rm -f has run. So rm -f repeats until the client exits. SIGKILL 30 s
    // later is only the last stop. Each rm -f gets 5 s, so a hung daemon
    // adds at most 5 s after the client exits.
    let expired = false, exited = false, sweep = null;
    const remove = (done) => execFile("docker", ["rm", "-f", name], { timeout: 5_000, killSignal: "SIGKILL" }, () => done());
    const again = () => remove(() => { if (!exited) sweep = setTimeout(again, 250); });
    const timer = name ? setTimeout(() => { expired = true; again(); }, timeoutMs) : null;
    const kill = name ? { timeout: timeoutMs + 30_000, killSignal: "SIGKILL" } : { timeout: timeoutMs };
    const child = execFile("docker", args, { ...kill, maxBuffer }, (err, stdout, stderr) => {
      exited = true;
      clearTimeout(timer);
      clearTimeout(sweep);
      // A removed container can still exit 0. A timeout is never a success.
      const done = () => resolve({
        code: expired ? (err && typeof err.code === "number" && err.code ? err.code : 124) : err ? (typeof err.code === "number" ? err.code : 1) : 0,
        stdout: String(stdout ?? ""),
        stderr: String(stderr ?? ""),
        timedOut: expired || Boolean(err?.killed),
      });
      // One last rm -f on timeout or Docker client/daemon error, and wait for it,
      // so a killed CLI or failed create cannot leave a running container behind.
      const clientError = Boolean(err) && (err.killed === true || typeof err.code !== "number" || err.code === 125);
      if (name && (expired || clientError)) remove(done); else done();
    });
    // Optional live tee. The callback still receives the full buffers; this is
    // only so a long engine can report progress before it exits.
    if (stream) {
      child.stdout?.on("data", (d) => stream("stdout", String(d)));
      child.stderr?.on("data", (d) => stream("stderr", String(d)));
    }
  });
}
