import { mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";

/** Shared by the web process and runner; read/modify/write must hold this lock. */
export async function withManifestLock<T>(root: string, action: () => Promise<T>): Promise<T> {
  const path = join(root, "manifest.lock");
  await mkdir(root, { recursive: true });
  const deadline = Date.now() + 60_000;
  while (true) {
    try {
      await writeFile(path, String(process.pid), { flag: "wx", mode: 0o600 });
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const pid = Number(await readFile(path, "utf8"));
        if (Number.isInteger(pid) && pid > 0) {
          try { process.kill(pid, 0); }
          catch (cause) { if ((cause as NodeJS.ErrnoException).code === "ESRCH") await rm(path); }
        }
      } catch (cause) { if ((cause as NodeJS.ErrnoException).code !== "ENOENT") throw cause; }
      if (Date.now() >= deadline) throw new Error("The download queue is busy; retrying later");
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  try { return await action(); }
  finally { await rm(path, { force: true }); }
}
