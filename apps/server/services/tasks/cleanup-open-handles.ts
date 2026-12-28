import { lstat } from "node:fs/promises";
import path from "node:path";
import { unidentifiedFilesystemHandle } from "./filesystem-handle-diagnostic.ts";

const MAX_BYTES = 8 * 1024 * 1024;
type Result = { exitCode: number | null; stdout: Buffer; stderr: Buffer; signalCode?: string | null };
export type HandleCommand = (command: string[]) => Result;
const command: HandleCommand = command => Bun.spawnSync(command, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000, maxBuffer: MAX_BYTES });
const contains = (root: string, file: string) => file === root || file.startsWith(`${root}${path.sep}`) || file === `${root} (deleted)`;
// Darwin exposes these as distinct kernel descriptor types, not vnodes:
// apple-oss-distributions/xnu bsd/sys/proc_info.h (PROX_FDTYPE_*).
// lsof's Darwin process_pipe_common also deliberately omits NAME for a pipe
// with no peer/count. A missing filesystem pathname remains an error.
const NAMELESS_KERNEL_HANDLES = new Set(["NPOLICY", "NEXUS", "PIPE"]);
class UnavailableHandleInventoryError extends Error {
  constructor(readonly descriptors: string[]) { super(`Filesystem descriptors became unavailable during inspection (${descriptors.join(", ")}); absence is unverified`); }
}

/** Enumerate open handles once instead of recursively walking installed files.
 * No process/descriptor is exempted unless a caller names it. NUL fields preserve spaces and newlines. */
export function assertRootHandleInventory(root: string, output: Buffer) {
  return assertPathsHandleInventory([root], output);
}
function assertPathsHandleInventory(roots: string[], output: Buffer, ignored: ReadonlySet<number> = new Set()) {
  if (!roots.length || roots.some(root => !path.isAbsolute(root) || path.normalize(root) !== root) || output.length === 0 || output.length > MAX_BYTES || !output.includes(0)) throw new Error("Root handle inventory is invalid or incomplete");
  const value = new TextDecoder("utf-8", { fatal: true }).decode(output);
  const unavailable: string[] = []; let active = false;
  let processId = 0, files = 0, current: { descriptor: string; type?: string; name?: string } | undefined;
  const finish = () => {
    if (!current) return;
    // Exact Darwin lsof err2nm(EBADF) observation, matching the client. It
    // never proves absence: validate this entire sample, then take a new one.
    if (current.type === undefined && /^\d{1,10}$/.test(current.descriptor) && current.name === "vnode: FD unavailable") {
      if (unavailable.length < 8) unavailable.push(`${processId}:${current.descriptor}`);
      files++; current = undefined; return;
    }
    if (!current.type || !current.name && !NAMELESS_KERNEL_HANDLES.has(current.type) || ["unknown", "UNKN"].includes(current.type)
      || ["DIR", "REG"].includes(current.type) && (!current.name || !path.isAbsolute(current.name))) throw unidentifiedFilesystemHandle(processId, current);
    if (current.name && !ignored.has(processId) && roots.some(root => contains(root, current!.name!))) active = true;
    files++; current = undefined;
  };
  for (const token of value.split("\0")) {
    const field = token.startsWith("\n") ? token.slice(1) : token;
    if (!field) continue;
    if (field[0] === "p") {
      finish(); if (!/^[1-9]\d*$/.test(field.slice(1))) throw new Error("Root handle process identity is malformed"); processId = Number(field.slice(1));
    } else if (field[0] === "f") {
      finish(); if (!processId || !field.slice(1)) throw new Error("Root handle descriptor identity is malformed"); current = { descriptor: field.slice(1) };
    } else if (field[0] === "t") {
      if (!current || current.type) throw new Error("Root handle type is malformed"); current.type = field.slice(1);
    } else if (field[0] === "n") {
      if (!current || current.name) throw new Error("Root handle name is malformed"); current.name = field.slice(1);
    } else throw new Error("Unexpected root handle inventory field");
  }
  finish(); if (!processId || !files) throw new Error("Root handle inventory is incomplete");
  if (active) throw new Error("A process still holds the linked worktree or its retained capture");
  if (unavailable.length) throw new UnavailableHandleInventoryError(unavailable);
}

/** Check every ancestor without following a symlink, including when the leaf has been removed. */
async function assertPathWithoutSymlinks(file: string) {
  if (!path.isAbsolute(file) || path.normalize(file) !== file) throw new Error("An exact absolute path is required");
  let current = path.parse(file).root;
  for (const part of file.slice(current.length).split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return null; throw error; });
    if (!stat) return;
    if (stat.isSymbolicLink()) throw new Error("Worktree path contains a symlink");
    if (current !== file && !stat.isDirectory()) throw new Error("Worktree path ancestor changed");
  }
}

export async function assertLinkedRootIdle(root: string, run: HandleCommand = command) {
  return assertLinkedPathsIdle([root], run);
}

function processesNamed(names: string[], run: HandleCommand) {
  const listed = run(["ps", "-axo", "pid=,comm="]);
  if (listed.exitCode !== 0 || listed.signalCode || !listed.stdout.length) throw new Error("Linked worktree process inspection failed");
  return new Set(listed.stdout.toString().split("\n").flatMap(line => {
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    return match && names.includes(path.basename(match[2]!)) ? [Number(match[1])] : [];
  }));
}

/** Each attempt is a fresh bounded process/handle snapshot for all exact roots.
 * Only the exact transient vnode observation retries, at most three samples.
 * `ignoreProcesses` exempts executables by name. */
export async function assertLinkedPathsIdle(roots: string[], run: HandleCommand = command, ignoreProcesses: string[] = []) {
  if (!roots.length || roots.length > 2000 || new Set(roots).size !== roots.length) throw new Error("Filesystem observation scope is invalid");
  for (const root of roots) await assertPathWithoutSymlinks(root);
  for (let attempt = 0; attempt < 3; attempt++) {
    const ignored = ignoreProcesses.length ? processesNamed(ignoreProcesses, run) : new Set<number>();
    const processes = run(["ps", "-axo", "pid=,command="]);
    if (processes.exitCode !== 0 || processes.signalCode || processes.stderr.length || !processes.stdout.length || processes.stdout.length > MAX_BYTES) throw new Error("Linked worktree process inspection failed");
    if (processes.stdout.toString().split("\n").some(line => roots.some(root => line.includes(root)) && !ignored.has(Number.parseInt(line, 10)))) throw new Error("A process command still references the linked worktree");
    const handles = run(["lsof", "-nP", "-F0pftn"]);
    if (handles.exitCode !== 0 || handles.signalCode || handles.stderr.length || handles.stdout.length > MAX_BYTES) throw new Error("Linked worktree open-handle inspection failed; absence is unverified");
    try { assertPathsHandleInventory(roots, handles.stdout, ignored); }
    catch (error) {
      if (error instanceof UnavailableHandleInventoryError && attempt < 2) continue;
      throw error;
    }
    for (const root of roots) await assertPathWithoutSymlinks(root);
    return;
  }
}
