import path from "node:path";

/**
 * @param {string} root
 * @param {Partial<NodeJS.ProcessEnv>} [source]
 * @returns {NodeJS.ProcessEnv & { HOME: string }}
 */
export function isolatedTestEnv(root, source = process.env) {
  const systemKeys = ["PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "TERM", "SystemRoot", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT"];
  return {
    ...Object.fromEntries(systemKeys.filter(key => source[key] !== undefined).map(key => [key, source[key]])),
    HOME: path.join(root, "home"),
    USERPROFILE: path.join(root, "home"),
    NODE_ENV: "test",
    NEXT_TELEMETRY_DISABLED: "1",
    TISTORY_DATA_DIR: root,
    TISTORY_TEST_ENV_DIR: path.join(root, "environment"),
    AWS_EC2_METADATA_DISABLED: "true",
    // Each test can select its own data fixture; an unset override follows it.
    TISTORY_BACKUP_DIR: "",
  };
}
