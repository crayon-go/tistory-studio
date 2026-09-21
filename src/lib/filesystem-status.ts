import fs from "node:fs";
import path from "node:path";
import { backupDir } from "./backups";
import { dataDir, dbPath } from "./db";
import type { StorageOperationsStatus, StorageVolumeStatus } from "./ops-types";
import { runtimeJoin, runtimeResolve } from "./runtime-path";

export function getStorageOperationsStatus(): StorageOperationsStatus {
  const dataPath = dataDir();
  const backupsPath = backupDir();
  const dataVolume = volumeStatus(dataPath);
  const backupVolume = volumeStatus(backupsPath);
  return {
    data: dataVolume.status === "down" ? dataVolume : { ...dataVolume, path: dataPath },
    backup: backupVolume.status === "down" ? backupVolume : { ...backupVolume, path: backupsPath },
    sameFilesystem: dataVolume.device !== null && dataVolume.device === backupVolume.device,
    breakdown: {
      databaseBytes: fileSize(dbPath()) + fileSize(`${dbPath()}-wal`) + fileSize(`${dbPath()}-shm`),
      thumbnailsBytes: directorySize(runtimeJoin(dataPath, "thumbnails")),
      failuresBytes: directorySize(runtimeJoin(dataPath, "failures")),
      backupsBytes: directorySize(backupsPath),
    },
  };
}

function volumeStatus(target: string): StorageVolumeStatus {
  try {
    const existing = nearestExistingPath(target);
    fs.accessSync(existing, fs.constants.R_OK | fs.constants.W_OK);
    if (fs.existsSync(target) && !fs.statSync(target).isDirectory()) {
      throw new Error(`${target} is not a directory`);
    }
    const stats = fs.statfsSync(existing);
    const totalBytes = stats.blocks * stats.bsize;
    const freeBytes = stats.bavail * stats.bsize;
    const freePercent = totalBytes > 0 ? (freeBytes / totalBytes) * 100 : 0;
    const status = freeBytes < 1024 ** 3 || freePercent < 5
      ? "down"
      : freeBytes < 5 * 1024 ** 3 || freePercent < 15
        ? "warn"
        : "ok";
    return {
      path: target,
      status,
      totalBytes,
      freeBytes,
      usedBytes: Math.max(0, totalBytes - freeBytes),
      freePercent,
      device: fs.statSync(existing).dev,
      error: null,
    };
  } catch (error) {
    return {
      path: target,
      status: "down",
      totalBytes: null,
      freeBytes: null,
      usedBytes: null,
      freePercent: null,
      device: null,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

function nearestExistingPath(target: string): string {
  let current = runtimeResolve(target);
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) throw new Error(`No accessible parent for ${target}`);
    current = parent;
  }
  return current;
}

function fileSize(filePath: string): number {
  try {
    const stat = fs.lstatSync(filePath);
    return stat.isFile() ? stat.size : 0;
  } catch {
    return 0;
  }
}

function directorySize(directory: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const entryPath = runtimeJoin(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) total += directorySize(entryPath);
    else if (entry.isFile()) total += fileSize(entryPath);
  }
  return total;
}
