/**
 * Small file helpers with explicit modes, so library code never depends on the
 * process umask and never overwrites an existing file by accident.
 */
import {
  chmodSync,
  mkdirSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";

/** Write a new UTF-8 text file with mode `0600`. Fails when it already exists. */
export function writeTextFile(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, text, { flag: "wx", mode: 0o600 });
}

/** Bytes available to an ordinary user on the filesystem holding `path`. */
export function availableBytes(path: string): number {
  const stat = statfsSync(path);
  return Number(stat.bavail) * Number(stat.bsize);
}

export function requireFreeSpace(path: string, needed: number, purpose: string): void {
  const free = availableBytes(path);
  // Keep a tenth plus 64 MiB of headroom for whatever else writes to the disk.
  const headroom = Math.ceil(needed / 10) + 64 * 2 ** 20;
  if (free < needed + headroom) {
    throw new Error(
      `not enough free space for ${purpose}: need ${needed + headroom} bytes, have ${free}`,
    );
  }
}

export function restrictMode(path: string): void {
  chmodSync(path, 0o600);
}
