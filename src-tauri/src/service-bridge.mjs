// Preloaded only into the detached "braavo daemon run" process. A stop
// requests the CLI's own graceful termination handler, including on Windows.
// Never send a signal to a PID supplied by a file or a renderer.
export function supervise(fs, proc, root, id, every, cancel) {
  if (!/^[a-zA-Z0-9]{20}$/.test(id)) throw Error("Invalid service identity");
  const owner = root + "/desktop-owner";
  const ready = root + "/ready-" + id;
  const stop = root + "/stop-" + id;
  const state = root + "/state.json";
  const owns = () => {
    try { return fs.readFileSync(owner, "utf8") === id; } catch { return false; }
  };
  const remove = file => { try { fs.unlinkSync(file); } catch {} };
  if (!owns() || fs.existsSync(state) || fs.existsSync(stop)) throw Error("Service start cancelled");
  let published = false;
  let ending = false;
  const finish = () => {
    ending = true;
    cancel(timer);
  };
  const timer = every(() => {
    if (ending || !proc.listenerCount("SIGTERM")) return;
    if (!owns() || fs.existsSync(stop)) {
      finish();
      proc.emit("SIGTERM");
      return;
    }
    if (!published) {
      try {
        const raw = fs.readFileSync(state, "utf8");
        if (JSON.parse(raw).pid !== proc.pid) return;
        fs.writeFileSync(ready, raw, { flag: "wx", mode: 0o600 });
        published = true;
      } catch { /* Wait for the CLI to finish publishing. */ }
    }
  }, 200);
  timer.unref();
  proc.once("exit", () => {
    finish();
    remove(ready);
    remove(stop);
    if (owns()) remove(owner);
  });
}
