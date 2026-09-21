import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface TraceResult {
  manifestCount: number;
  serverManifestCount: number;
  rootManifestCount: number;
  referenceCount: number;
  uniqueFileCount: number;
  failures: string[];
}

function within(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function verifyTraces(
  projectRoot: string,
  distDir = process.env.TISTORY_E2E_DIST_DIR ?? ".next",
): TraceResult {
  const result: TraceResult = {
    manifestCount: 0, serverManifestCount: 0, rootManifestCount: 0,
    referenceCount: 0, uniqueFileCount: 0, failures: [],
  };
  let root: string;
  let dist: string;
  try {
    const project = path.resolve(projectRoot);
    root = fs.realpathSync(projectRoot);
    const requested = path.resolve(project, distDir);
    dist = within(project, requested) ? path.resolve(root, path.relative(project, requested)) : requested;
    // Validate before enumerating anything; a build must be a real project subdirectory.
    if (!distDir.trim() || dist === root || !within(root, dist) || fs.realpathSync(dist) !== dist || !fs.statSync(dist).isDirectory()) {
      throw new Error("invalid dist");
    }
  } catch {
    result.failures.push("Invalid dist directory: expected an existing, non-symlink subdirectory of the project root.");
    return result;
  }

  const dependencies = [path.join(root, "node_modules"), path.join(dist, "node_modules"), path.join(dist, "server/node_modules")];
  const isDependency = (file: string) => dependencies.some((directory) => within(directory, file));
  const rootFiles = new Set(["package.json", "next.config.js", "next.config.mjs", "next.config.ts", "tsconfig.json", "envConfig.ts"]);
  const policy = (file: string): string | undefined => {
    if (!within(root, file)) return "reference escapes project root";
    if (isDependency(file)) return;
    const parts = path.relative(root, file).split(path.sep);
    const name = path.basename(file);
    if (parts.some((part) => part.toLowerCase().startsWith(".env")) ||
        /\.(?:db|sqlite|sqlite3)(?:-(?:wal|shm|journal))?$/i.test(name) ||
        /\.(?:pem|key|p12|pfx|jks|keystore)$/i.test(name) ||
        /^id_(?:rsa|dsa|ecdsa|ed25519)(?:\.|$)/i.test(name) ||
        (/\.json$/i.test(name) && /credential|secret|private|service[-_]?account|token|session/i.test(name))) {
      return "sensitive local file";
    }
    if (within(dist, file) || within(path.join(root, "src/lib"), file) ||
        file === path.join(root, "scripts/worker.ts") ||
        (parts.length === 1 && rootFiles.has(name))) return;
    return "unapproved local file outside current dist";
  };

  const checked = new Map<string, string | undefined>();
  const checkReference = (file: string): string | undefined => {
    if (checked.has(file)) return checked.get(file);
    let failure = policy(file);
    if (!failure) {
      try {
        const target = fs.realpathSync(file);
        failure = policy(target);
        if (failure) failure = `symlink target: ${failure}`;
        else {
          const stat = fs.statSync(file);
          // Next also traces the generated external package directory symlink itself.
          const packageLink = stat.isDirectory() && fs.lstatSync(file).isSymbolicLink() &&
            isDependency(file) && within(path.join(root, "node_modules"), target);
          if (!stat.isFile() && !packageLink) failure = "reference is not a file or an internal dependency symlink";
        }
      } catch {
        failure = "missing or unresolvable reference";
      }
    }
    checked.set(file, failure);
    return failure;
  };

  const inspect = (manifest: string, server: boolean) => {
    result.manifestCount++;
    if (server) result.serverManifestCount++;
    else result.rootManifestCount++;
    const label = path.relative(root, manifest);
    let files: unknown;
    try {
      // Only manifests are read, never traced file contents or symlinked manifests.
      if (fs.realpathSync(manifest) !== manifest || !fs.statSync(manifest).isFile()) throw new Error("invalid manifest");
      const parsed: unknown = JSON.parse(fs.readFileSync(manifest, "utf8"));
      if (!parsed || typeof parsed !== "object" || !("files" in parsed)) throw new Error("invalid manifest");
      files = parsed.files;
      if (!Array.isArray(files)) throw new Error("invalid files");
    } catch {
      result.failures.push(`${label}: invalid, unreadable, or symlinked trace manifest`);
      return;
    }
    for (const reference of files as unknown[]) {
      result.referenceCount++;
      if (typeof reference !== "string" || !reference || reference.includes("\0") || path.isAbsolute(reference)) {
        result.failures.push(`${label}: expected a nonempty relative file reference`);
        continue;
      }
      const file = path.resolve(path.dirname(manifest), reference);
      const failure = checkReference(file);
      if (failure) result.failures.push(`${label}: ${JSON.stringify(reference)}: ${failure}`);
    }
  };

  const walkServer = (directory: string) => {
    if (fs.realpathSync(directory) !== directory) {
      result.failures.push(`${path.relative(root, directory)}: symlinked trace directory`);
      return;
    }
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = path.join(directory, entry.name);
      if (entry.name.endsWith(".nft.json")) inspect(file, true);
      else if (entry.isDirectory()) walkServer(file);
      else if (entry.isSymbolicLink()) {
        // Turbopack's external package links may point back to project node_modules.
        try {
          const target = fs.realpathSync(file);
          if (!within(root, target) || (fs.statSync(file).isDirectory() &&
              !(isDependency(file) && within(path.join(root, "node_modules"), target)))) {
            result.failures.push(`${path.relative(root, file)}: unapproved symlink in trace directory`);
          }
        } catch {
          result.failures.push(`${path.relative(root, file)}: unresolvable symlink in trace directory`);
        }
      }
    }
  };

  try {
    for (const name of fs.readdirSync(dist).sort()) {
      if (name.endsWith(".nft.json")) inspect(path.join(dist, name), false);
    }
    walkServer(path.join(dist, "server"));
  } catch {
    result.failures.push("Could not enumerate all server trace manifests.");
  }
  result.uniqueFileCount = checked.size;
  if (!result.manifestCount) result.failures.push("No trace manifests found.");
  if (!result.serverManifestCount) result.failures.push("No server trace manifests found.");
  return result;
}

const script = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  if (process.argv.length > 3) {
    console.error("Usage: npm run verify:traces -- [dist-directory]");
    process.exitCode = 1;
  } else {
    const result = verifyTraces(path.resolve(path.dirname(script), ".."), process.argv[2]);
    console.log(`Traces: ${result.manifestCount} manifests (${result.serverManifestCount} server, ${result.rootManifestCount} root), ${result.referenceCount} references, ${result.uniqueFileCount} unique files, ${result.failures.length} violations.`);
    for (const failure of result.failures) console.error(failure);
    process.exitCode = result.failures.length ? 1 : 0;
  }
}
