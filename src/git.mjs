/** Read Git metadata through Pi's public execution API, without taking over its terminal footer. */
export async function readGitBranch(pi, cwd, signal) {
  const options = { cwd, signal, timeout: 2000, maxBuffer: 4096 };
  try {
    const ref = await pi.exec('git', ['--no-optional-locks', 'symbolic-ref', '--quiet', '--short', 'HEAD'], options);
    if (ref.killed || ref.truncated || signal?.aborted) return null;
    if (ref.code === 0) return ref.stdout.trim() || null;
    if (ref.code !== 1) return null;
    const head = await pi.exec('git', ['--no-optional-locks', 'rev-parse', '--short', 'HEAD'], options);
    return head.code === 0 && !head.killed && !head.truncated && !signal?.aborted
      ? `Detached HEAD (${head.stdout.trim()})` : null;
  } catch { return null; }
}

/** Refresh while the web UI is running, including branch changes made outside Pi. */
export function watchGitBranch(pi, cwd, onChange) {
  const controller = new AbortController();
  let timer;
  async function refresh() {
    const branch = await readGitBranch(pi, cwd, controller.signal);
    if (controller.signal.aborted) return;
    onChange(branch);
    timer = setTimeout(refresh, 5000);
    timer.unref();
  }
  void refresh();
  return () => { controller.abort(); clearTimeout(timer); };
}
