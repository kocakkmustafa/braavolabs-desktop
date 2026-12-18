// Preloaded only in the detached "braavo daemon run" process. Never use
// process.kill with a PID taken from the renderer or a state file.
export function supervise(fs, proc, root, id, every, cancel, now = Date.now) {
  if (!/^[a-zA-Z0-9]{20}$/.test(id)) throw Error("Invalid service identity");
  const owner = root + "/desktop-owner";
  const ready = root + "/ready-" + id;
  const stop = root + "/stop-" + id;
  const commit = root + "/commit-" + id;
  const retired = root + "/desktop-retired";
  const state = root + "/state.json";
  const owns = () => {
    try { return fs.readFileSync(owner, "utf8") === id; } catch { return false; }
  };
  const remove = file => { try { fs.unlinkSync(file); } catch {} };
  try {
    if (!owns() || fs.existsSync(stop)) throw Error("Service start cancelled");
    if (fs.existsSync(state) && (!fs.existsSync(retired) ||
        fs.readFileSync(state, "utf8") !== fs.readFileSync(retired, "utf8"))) throw Error("Another daemon exists");
  } catch (error) {
    if (owns()) {
      remove(stop);
      remove(owner);
    }
    throw error;
  }
  const deadline = now() + 18000;
  let published = false;
  let forceAt;
  const timer = every(() => {
    if (forceAt !== undefined) {
      if (now() >= forceAt) proc.exit(1);
      return;
    }
    const readyToStop = proc.listenerCount("SIGTERM") > 0;
    if (!owns() || fs.existsSync(stop) ||
        (now() >= deadline && (!published || !fs.existsSync(commit)))) {
      forceAt = now() + 8000;
      if (readyToStop) proc.emit("SIGTERM");
      else proc.exit(1);
      return;
    }
    if (!published && readyToStop) {
      try {
        const raw = fs.readFileSync(state, "utf8");
        if (JSON.parse(raw).pid !== proc.pid) return;
        fs.writeFileSync(ready, raw, { flag: "wx", mode: 0o600 });
        remove(retired);
        published = true;
      } catch { /* Wait for the CLI to finish publishing. */ }
    }
  }, 200);
  timer.unref();
  proc.once("exit", () => {
    cancel(timer);
    // Keep a receipt, never delete the CLI discovery file. Its own
    // runningDaemon check handles a dead PID on a later explicit start.
    if (owns() && fs.existsSync(state)) {
      try {
        const raw = fs.readFileSync(state, "utf8");
        if (JSON.parse(raw).pid === proc.pid) {
          remove(retired);
          fs.writeFileSync(retired, raw, {flag:"wx",mode:0o600});
        }
      } catch { /* Unknown ownership stays unavailable. */ }
    }
    remove(ready);
    remove(stop);
    remove(commit);
    if (owns()) remove(owner);
  });
}
