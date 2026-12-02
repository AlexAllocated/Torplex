import { createHash } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { copyFile, link, lstat, mkdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { safeIngestPath, type IngestFileRoute } from "./ingest-files";

async function hash(path: string) {
  const value = createHash("sha256");
  for await (const part of createReadStream(path)) value.update(part);
  return value.digest("hex");
}
async function exists(path: string) { try { await lstat(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; } }

export async function ingestVerificationFiles(sourceRoot: string, destinationRoot: string, receiptRoot: string, routes: IngestFileRoute[]) {
  let sourceIsFile = false;
  try { sourceIsFile = (await stat(sourceRoot)).isFile(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    sourceIsFile = (await readFile(join(receiptRoot, "root-kind"), "utf8")) === "file";
  }
  const videos: string[] = [];
  for (const route of routes.filter((route) => /\.(?:mkv|mp4|m4v|avi|mov|webm|ts|m2ts)$/i.test(route.sourcePath))) {
    const source = sourceIsFile ? sourceRoot : join(sourceRoot, safeIngestPath(route.sourcePath));
    if (await exists(source)) { videos.push(source); continue; }
    const destination = join(destinationRoot, safeIngestPath(route.relativeDestination));
    const receipt = join(receiptRoot, createHash("sha256").update(route.sourcePath).digest("hex"));
    const expected = await readFile(receipt, "utf8");
    if (!expected || await hash(destination) !== expected) throw new Error("Previously organized media failed recovery verification");
    videos.push(destination);
  }
  return videos;
}

/** Receipts allow recovery after a process stops between individual file moves. */
export async function organizeIngestFiles(sourceRoot: string, destinationRoot: string, receiptRoot: string, routes: IngestFileRoute[]) {
  await mkdir(destinationRoot, { recursive: true });
  await mkdir(receiptRoot, { recursive: true });
  const canonicalDestination = await realpath(destinationRoot);
  let sourceIsFile: boolean;
  try {
    sourceIsFile = (await stat(sourceRoot)).isFile();
    await writeFile(join(receiptRoot, "root-kind"), sourceIsFile ? "file" : "directory");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    sourceIsFile = (await readFile(join(receiptRoot, "root-kind"), "utf8")) === "file";
  }
  const destinations = new Set<string>();
  for (const route of routes) {
    const source = sourceIsFile ? sourceRoot : join(sourceRoot, safeIngestPath(route.sourcePath));
    const destination = join(destinationRoot, safeIngestPath(route.relativeDestination));
    await mkdir(dirname(destination), { recursive: true });
    const parent = await realpath(dirname(destination));
    if (parent !== canonicalDestination && !parent.startsWith(`${canonicalDestination}/`)) throw new Error("Media destination escapes its catalog folder");
    const receipt = join(receiptRoot, createHash("sha256").update(route.sourcePath).digest("hex"));
    let expectedHash = "";
    try { expectedHash = await readFile(receipt, "utf8"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    const sourceExists = await exists(source);
    if (sourceExists) {
      const sourceStat = await lstat(source);
      const actualSource = await realpath(source);
      const allowedSource = await realpath(sourceIsFile ? dirname(sourceRoot) : sourceRoot);
      if (!sourceStat.isFile() || sourceStat.isSymbolicLink() || !actualSource.startsWith(`${allowedSource}/`)
        || sourceStat.size !== route.length) throw new Error("Downloaded file does not match the catalog route");
      expectedHash = await hash(source);
      await writeFile(`${receipt}.tmp`, expectedHash, { mode: 0o600 });
      await rename(`${receipt}.tmp`, receipt);
    }
    if (!expectedHash) throw new Error(`Downloaded source is missing: ${route.sourcePath}`);
    if (await exists(destination)) {
      if ((await lstat(destination)).isSymbolicLink() || await hash(destination) !== expectedHash) throw new Error(`An existing library file differs from the download: ${route.relativeDestination}`);
      if (sourceExists && resolve(source) !== resolve(destination)) await unlink(source);
    } else {
      if (!sourceExists) throw new Error(`Downloaded source is missing: ${route.sourcePath}`);
      // Never replace an existing library file, even if another request races us.
      try { await link(source, destination); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        await copyFile(source, destination, constants.COPYFILE_EXCL);
      }
      if (await hash(destination) !== expectedHash) throw new Error("Organized media failed its copy verification");
      await unlink(source);
    }
    destinations.add(dirname(destination));
  }
  return [...destinations];
}
