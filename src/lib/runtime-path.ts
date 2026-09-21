import path from "node:path";

// Databases, sessions, backups and generated images are supplied at runtime, not
// deployment assets. Keep their path semantics while avoiding guessed build-time globs.
export function runtimeJoin(...parts: string[]): string {
  return path.join(/* turbopackIgnore: true */ ...parts);
}

export function runtimeResolve(...parts: string[]): string {
  return path.resolve(/* turbopackIgnore: true */ ...parts);
}
