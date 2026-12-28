/**
 * reader.ts — Plist reading/writing utilities using PlistBuddy and Python plistlib.
 *
 * Migrated from columnLayout.ts to be shared across tools.
 *
 * All externally supplied values (paths, names, prefixes, suffixes, limits)
 * are passed to the Python scripts as argv entries or JSON arguments and read
 * back with sys.argv / json.loads. No value is ever interpolated into script
 * text, and no command is composed as a shell string.
 */

import { execFileSync } from "node:child_process";

const PLISTBUDDY = "/usr/libexec/PlistBuddy";

/** Maximum length accepted for a group/rule name used as a plist key part. */
const MAX_NAME_LENGTH = 512;

/**
 * Throw unless `name` is a usable plist key component: non-empty, within the
 * length limit, and free of control characters (quotes, backslashes, umlauts
 * and spaces are allowed — real groups have them).
 */
export function assertValidName(name: string, label: string): void {
  if (typeof name !== "string" || name.length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  if (name.length > MAX_NAME_LENGTH) {
    throw new Error(`${label} exceeds the maximum length of ${MAX_NAME_LENGTH} characters`);
  }
  if (/[\u0000-\u001F\u007F-\u009F]/.test(name)) {
    throw new Error(`${label} contains control characters`);
  }
}

/**
 * Run PlistBuddy with a command against a plist file.
 * Returns trimmed stdout, or null if the key does not exist.
 */
export function plistRead(plistPath: string, command: string): string | null {
  try {
    const result = execFileSync(PLISTBUDDY, ["-c", command, plistPath], {
      encoding: "utf-8",
      timeout: 10_000,
    });
    return result.trim();
  } catch {
    return null;
  }
}

/**
 * Parse a PlistBuddy "Array { ... }" output into a string array.
 */
export function parsePlistBuddyArray(raw: string): string[] {
  return raw
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && l !== "Array {" && l !== "}");
}

/**
 * Parse a PlistBuddy "Dict { key = value ... }" output into a Record.
 */
export function parsePlistBuddyDict(raw: string): Record<string, number> {
  const result: Record<string, number> = {};
  const lines = raw
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l !== "" && l !== "Dict {" && l !== "}");
  for (const line of lines) {
    const match = line.match(/^(\S+)\s*=\s*(.+)$/);
    if (match) {
      result[match[1]] = parseFloat(match[2]);
    }
  }
  return result;
}

/**
 * Python script for prefix lookup. Values arrive via sys.argv / json.loads:
 * argv[1] = plist path, argv[2] = prefixes as JSON array, argv[3] = limit.
 */
const KEYS_BY_PREFIX_SCRIPT = `
import plistlib, sys, json

plist_path = sys.argv[1]
prefixes = json.loads(sys.argv[2])
limit = int(sys.argv[3])

with open(plist_path, 'rb') as f:
    data = plistlib.load(f)
names = set()
for k in data:
    for p in prefixes:
        if k.startswith(p):
            names.add(k[len(p):])
names = [n for n in names if not n.startswith('Outline')]
names.sort()
print('\\n'.join(names[:limit]))
`.trim();

/**
 * Get all plist keys matching a prefix pattern using Python plistlib.
 * Returns extracted base names (portion after the prefix).
 */
export function getPlistKeysByPrefix(
  plistPath: string,
  prefixes: string[],
  limit = 200
): string[] {
  try {
    const result = execFileSync(
      "python3",
      ["-I", "-c", KEYS_BY_PREFIX_SCRIPT, plistPath, JSON.stringify(prefixes), String(limit)],
      {
        encoding: "utf-8",
        timeout: 10_000,
      }
    );
    return result.trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Python script for the key copy. Values arrive via sys.argv / json.loads:
 * argv[1] = plist path, argv[2] = source base name, argv[3] = target base
 * name, argv[4] = suffixes as JSON array. The write is atomic: a temp file in
 * the same folder is filled first, then renamed over the target.
 */
const COPY_KEYS_SCRIPT = `
import plistlib, sys, copy, json, os, tempfile, stat

plist_path = sys.argv[1]
source = sys.argv[2]
target = sys.argv[3]
suffixes = json.loads(sys.argv[4])

with open(plist_path, 'rb') as f:
    data = plistlib.load(f)

copied = []
for suffix in suffixes:
    src_key = suffix + '-' + source
    tgt_key = suffix + '-' + target
    if src_key in data:
        data[tgt_key] = copy.deepcopy(data[src_key])
        copied.append(tgt_key)

if not copied:
    print('ERROR: no source keys found for: ' + source, file=sys.stderr)
    sys.exit(1)

folder = os.path.dirname(os.path.abspath(plist_path))
mode = stat.S_IMODE(os.stat(plist_path).st_mode)
fd, tmp_path = tempfile.mkstemp(dir=folder, prefix='.plist-copy-', suffix='.tmp')
try:
    with os.fdopen(fd, 'wb') as f:
        plistlib.dump(data, f, fmt=plistlib.FMT_BINARY)
    os.chmod(tmp_path, mode)
    os.replace(tmp_path, plist_path)
except BaseException:
    try:
        os.unlink(tmp_path)
    except OSError:
        pass
    raise

print('\\n'.join(copied))
`.trim();

/**
 * Copy plist keys from source to target using Python plistlib (atomic read/write).
 */
export function copyPlistKeys(
  plistPath: string,
  suffixes: string[],
  sourceBaseName: string,
  targetBaseName: string
): { ok: boolean; keysCopied: string[]; error?: string } {
  try {
    assertValidName(sourceBaseName, "source name");
    assertValidName(targetBaseName, "target name");
  } catch (err) {
    return {
      ok: false,
      keysCopied: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  try {
    const result = execFileSync(
      "python3",
      ["-I", "-c", COPY_KEYS_SCRIPT, plistPath, sourceBaseName, targetBaseName, JSON.stringify(suffixes)],
      {
        encoding: "utf-8",
        timeout: 15_000,
      }
    );
    return { ok: true, keysCopied: result.trim().split("\n").filter(Boolean) };
  } catch (err) {
    return {
      ok: false,
      keysCopied: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}