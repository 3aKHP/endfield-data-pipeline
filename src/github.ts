/**
 * Thin wrapper over the GitHub CLI, shared by both release pipelines. It is
 * the only place that shells out to `gh`, so argument quoting, error reporting
 * and the rule that output is JSON never diverge between them.
 */

export async function runGh(args: string[]): Promise<string> {
  const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  const exit = await proc.exited;
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  if (exit !== 0) {
    throw new Error(`gh ${args.join(" ")} failed (exit ${exit}): ${stderr.trim()}`);
  }
  return stdout.trim();
}

/** Run `gh` and parse its JSON output. */
export async function ghJson<T>(args: string[]): Promise<T> {
  return JSON.parse(await runGh(args)) as T;
}

/** Whether `gh` answers successfully for these arguments, without throwing. */
export async function ghSucceeds(args: string[]): Promise<boolean> {
  const proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  const exit = await proc.exited;
  await new Response(proc.stdout).text();
  await new Response(proc.stderr).text();
  return exit === 0;
}
