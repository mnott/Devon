import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  assertValidName,
  copyPlistKeys,
  getPlistKeysByPrefix,
} from "./plist/reader.js";

const SUFFIXES = [
  "ListColumnsHorizontal",
  "TableView Columns ListColumnsHorizontal",
  "TableView Column Widths ListColumnsHorizontal",
];
const PREFIXES = SUFFIXES.map((s) => `${s}-`);

const PY_WRITE = `
import plistlib, sys, json
with open(sys.argv[1], 'wb') as f:
    plistlib.dump(json.loads(sys.argv[2]), f, fmt=plistlib.FMT_BINARY)
`.trim();

const PY_READ = `
import plistlib, sys, json
with open(sys.argv[1], 'rb') as f:
    print(json.dumps(plistlib.load(f)))
`.trim();

function writePlist(path: string, data: Record<string, unknown>): void {
  execFileSync("python3", ["-I", "-c", PY_WRITE, path, JSON.stringify(data)], { encoding: "utf-8" });
}

function readPlist(path: string): Record<string, unknown> {
  const out = execFileSync("python3", ["-I", "-c", PY_READ, path], { encoding: "utf-8" });
  return JSON.parse(out) as Record<string, unknown>;
}

function tempFolder(): string {
  return mkdtempSync(join(tmpdir(), "plist-test-"));
}

/** Base plist: one full layout for the source name plus unrelated entries. */
function baseData(source: string): Record<string, unknown> {
  const data: Record<string, unknown> = {
    [`${SUFFIXES[0]}-${source}`]: ["Subject", "From", "Date"],
    [`${SUFFIXES[1]}-${source}`]: ["Subject", "From", "Date", "Size"],
    [`${SUFFIXES[2]}-${source}`]: { Subject: 200, From: 150, Date: 90 },
  };
  data[`${SUFFIXES[0]}-Other`] = ["Untouched"];
  data["UnrelatedKey"] = "unchanged";
  data["UnrelatedNumber"] = 7;
  return data;
}

/**
 * Names built from characters that must survive a round trip unchanged.
 * `markerPath` is a path that must never come into existence.
 */
function specialNames(markerPath: string): string[] {
  return [
    'a\\"; touch ' + markerPath + '; echo "',
    "a\\'; touch " + markerPath + "; echo '",
    'quote "double" here',
    "quote 'single' here",
    "x' + __import__('os').system('touch " + markerPath + "') + '",
    "semi; touch " + markerPath,
    "hash# touch " + markerPath,
    "dollar$(touch " + markerPath + ")",
    "back" + String.fromCharCode(96) + "touch " + markerPath + String.fromCharCode(96),
    "umlaut ä ö ü ß",
    "with spaces and  double  spaces",
  ];
}

function folderFiles(folder: string): string[] {
  return readdirSync(folder).sort();
}

// ---------------------------------------------------------------------------
// 1. target names with special characters
// ---------------------------------------------------------------------------

test("copyPlistKeys: target name with backslash and double quote is stored verbatim", () => {
  const folder = tempFolder();
  const plist = join(folder, "prefs.plist");
  const marker = join(folder, "marker-created");
  const name = 'a\\"; touch ' + marker + '; echo "';
  const data = baseData("Src");
  writePlist(plist, data);
  const before = readFileSync(plist);

  const res = copyPlistKeys(plist, SUFFIXES, "Src", name);

  assert.equal(res.ok, true, res.error);
  assert.deepEqual(res.keysCopied, SUFFIXES.map((s) => `${s}-${name}`));
  const after = readPlist(plist);
  for (const s of SUFFIXES) {
    assert.deepEqual(after[`${s}-${name}`], data[`${s}-Src`]);
  }
  for (const key of Object.keys(data)) {
    assert.deepEqual(after[key], data[key], `key changed: ${key}`);
  }
  assert.equal(Object.keys(after).length, Object.keys(data).length + SUFFIXES.length);
  assert.ok(before.length > 0);
  assert.deepEqual(folderFiles(folder), ["prefs.plist"]);
});

test("copyPlistKeys: every special target name round trips and nothing else changes", () => {
  for (const name of specialNames("MARKER")) {
    const folder = tempFolder();
    const plist = join(folder, "prefs.plist");
    const marker = join(folder, "MARKER");
    const data = baseData("Src");
    writePlist(plist, data);

    const res = copyPlistKeys(plist, SUFFIXES, "Src", name);

    assert.equal(res.ok, true, `name ${JSON.stringify(name)}: ${res.error}`);
    assert.deepEqual(res.keysCopied, SUFFIXES.map((s) => `${s}-${name}`));
    const after = readPlist(plist);
    for (const s of SUFFIXES) {
      assert.deepEqual(after[`${s}-${name}`], data[`${s}-Src`], `key missing for ${JSON.stringify(name)}`);
    }
    for (const key of Object.keys(data)) {
      assert.deepEqual(after[key], data[key], `key changed for ${JSON.stringify(name)}: ${key}`);
    }
    assert.equal(Object.keys(after).length, Object.keys(data).length + SUFFIXES.length);
    assert.deepEqual(folderFiles(folder), ["prefs.plist"], `leftover files for ${JSON.stringify(name)}`);
    assert.ok(!existsSync(marker), `a file was created for ${JSON.stringify(name)}`);
  }
});

// ---------------------------------------------------------------------------
// 2. the same strings as source name and as prefix
// ---------------------------------------------------------------------------

test("copyPlistKeys: special source name is read and copied to a plain target", () => {
  for (const name of specialNames("MARKER")) {
    const folder = tempFolder();
    const plist = join(folder, "prefs.plist");
    const marker = join(folder, "MARKER");
    const data = baseData(name);
    writePlist(plist, data);

    const res = copyPlistKeys(plist, SUFFIXES, name, "Plain");

    assert.equal(res.ok, true, `source ${JSON.stringify(name)}: ${res.error}`);
    assert.deepEqual(res.keysCopied, SUFFIXES.map((s) => `${s}-Plain`));
    const after = readPlist(plist);
    for (const s of SUFFIXES) {
      assert.deepEqual(after[`${s}-Plain`], data[`${s}-${name}`]);
      assert.deepEqual(after[`${s}-${name}`], data[`${s}-${name}`], "source key changed");
    }
    assert.equal(Object.keys(after).length, Object.keys(data).length + SUFFIXES.length);
    assert.deepEqual(folderFiles(folder), ["prefs.plist"]);
    assert.ok(!existsSync(marker), `a file was created for ${JSON.stringify(name)}`);
  }
});

test("getPlistKeysByPrefix: a special string as prefix matches and returns the remainder", () => {
  for (const name of specialNames("MARKER")) {
    const folder = tempFolder();
    const plist = join(folder, "prefs.plist");
    const marker = join(folder, "MARKER");
    const data: Record<string, unknown> = {
      [`${name}-first`]: [name],
      [`${name}-second`]: [name],
      "UnrelatedKey": "unchanged",
    };
    writePlist(plist, data);

    const found = getPlistKeysByPrefix(plist, [name], 50);

    assert.deepEqual(found, ["-first", "-second"], `prefix ${JSON.stringify(name)}`);
    assert.deepEqual(folderFiles(folder), ["prefs.plist"]);
    assert.ok(!existsSync(marker), `a file was created for ${JSON.stringify(name)}`);
  }
});

test("getPlistKeysByPrefix: layout prefixes still match a special base name", () => {
  for (const name of specialNames("MARKER")) {
    const folder = tempFolder();
    const plist = join(folder, "prefs.plist");
    const marker = join(folder, "MARKER");
    const data: Record<string, unknown> = {};
    for (const s of SUFFIXES) data[`${s}-${name}`] = [name];
    data["UnrelatedKey"] = "unchanged";
    writePlist(plist, data);

    const found = getPlistKeysByPrefix(plist, PREFIXES, 50);

    assert.deepEqual(found, [name], `prefix ${JSON.stringify(name)}`);
    assert.deepEqual(folderFiles(folder), ["prefs.plist"]);
    assert.ok(!existsSync(marker), `a file was created for ${JSON.stringify(name)}`);
  }
});

test("getPlistKeysByPrefix: a special prefix with no match returns an empty list", () => {
  const folder = tempFolder();
  const plist = join(folder, "prefs.plist");
  writePlist(plist, { "ListColumnsHorizontal-Plain": ["A"] });
  assert.deepEqual(getPlistKeysByPrefix(plist, ["ListColumnsHorizontal-a\\'"], 50), []);
});

// ---------------------------------------------------------------------------
// 3. refused names leave the file untouched
// ---------------------------------------------------------------------------

test("copyPlistKeys: control characters, an empty name and an over-long name are refused", () => {
  const refused: Array<[string, string]> = [
    ["control character", "line\u0001break"],
    ["delete character", "bell\u007F"],
    ["c1 control character", "x\u0085y"],
    ["empty name", ""],
    ["513 characters", "x".repeat(513)],
  ];

  for (const [label, name] of refused) {
    const folder = tempFolder();
    const plist = join(folder, "prefs.plist");
    writePlist(plist, baseData("Src"));
    const before = readFileSync(plist);

    const asTarget = copyPlistKeys(plist, SUFFIXES, "Src", name);
    assert.equal(asTarget.ok, false, `${label} accepted as target`);
    assert.ok(asTarget.error, `${label}: no error reported`);
    assert.deepEqual(readFileSync(plist), before, `${label} changed the file`);

    const asSource = copyPlistKeys(plist, SUFFIXES, name, "Plain");
    assert.equal(asSource.ok, false, `${label} accepted as source`);
    assert.ok(asSource.error, `${label}: no error reported`);
    assert.deepEqual(readFileSync(plist), before, `${label} changed the file`);

    assert.deepEqual(folderFiles(folder), ["prefs.plist"], `${label} left files behind`);
  }

  assert.throws(() => assertValidName("a\u0000b", "name"), /control characters/);
  assert.throws(() => assertValidName("", "name"), /non-empty/);
  assert.throws(() => assertValidName("x".repeat(513), "name"), /maximum length/);
  assert.doesNotThrow(() => assertValidName("x".repeat(512), "name"));
});

// ---------------------------------------------------------------------------
// 4. uuid arguments are checked before anything is read
// ---------------------------------------------------------------------------

const fakeHome = mkdtempSync(join(tmpdir(), "plist-home-"));
process.env.HOME = fakeHome;
const { copyColumnLayoutTool } = await import("../tools/custom/column-layout.js");

test("copy_column_layout: a targetUuid that is not a UUID is refused before any read", async () => {
  const bad = ["not-a-uuid", "4A469368-1", "4A469368-1A2B-3C4D-5E6F-7A8B9C0D1E2F3", "$(touch x)", "'; DROP--"];
  for (const targetUuid of bad) {
    const res = await copyColumnLayoutTool.run({
      sourceName: "Src",
      targetName: "Dst",
      targetUuid,
    });
    assert.equal((res as { success: boolean }).success, false, `accepted ${JSON.stringify(targetUuid)}`);
    assert.match((res as { error: string }).error, /not a valid UUID/, `wrong error for ${JSON.stringify(targetUuid)}`);
  }
  // The home folder holds no plist at all, so a read would report a missing
  // layout instead — reaching the UUID check first proves nothing was read.
  assert.deepEqual(readdirSync(fakeHome), []);
});

test("copy_column_layout: a sourceUuid that is not a UUID is refused before any read", async () => {
  for (const sourceUuid of ["nope", "1234-5678", "a;rm"]) {
    const res = await copyColumnLayoutTool.run({
      sourceName: "Src",
      targetName: "Dst",
      sourceUuid,
    });
    assert.equal((res as { success: boolean }).success, false, `accepted ${JSON.stringify(sourceUuid)}`);
    assert.match((res as { error: string }).error, /not a valid UUID/, `wrong error for ${JSON.stringify(sourceUuid)}`);
  }
  assert.deepEqual(readdirSync(fakeHome), []);
});

test("copy_column_layout: a well-formed uuid passes the argument check", async () => {
  const res = await copyColumnLayoutTool.run({
    sourceName: "Src",
    targetName: "Dst",
    targetUuid: "4A469368-1A2B-3C4D-5E6F-7A8B9C0D1E2F",
  });
  const r = res as { success: boolean; error?: string };
  assert.equal(r.success, false);
  assert.doesNotMatch(r.error ?? "", /not a valid UUID/);
  assert.match(r.error ?? "", /not found/);
});

// ---------------------------------------------------------------------------
// 5. file mode and leftover files
// ---------------------------------------------------------------------------

test("copyPlistKeys: the file mode is kept and no temp file is left behind", () => {
  const folder = tempFolder();
  const plist = join(folder, "prefs.plist");
  writePlist(plist, baseData("Src"));
  chmodSync(plist, 0o600);

  const res = copyPlistKeys(plist, SUFFIXES, "Src", "Dst");

  assert.equal(res.ok, true, res.error);
  assert.equal(statSync(plist).mode & 0o777, 0o600);
  assert.deepEqual(folderFiles(folder), ["prefs.plist"]);
});

test("copyPlistKeys: a refused copy leaves the folder as it was", () => {
  const folder = tempFolder();
  const plist = join(folder, "prefs.plist");
  writePlist(plist, baseData("Src"));
  chmodSync(plist, 0o640);
  const before = readFileSync(plist);

  const res = copyPlistKeys(plist, SUFFIXES, "Src", "bad\u0007name");

  assert.equal(res.ok, false);
  assert.equal(statSync(plist).mode & 0o777, 0o640);
  assert.deepEqual(readFileSync(plist), before);
  assert.deepEqual(folderFiles(folder), ["prefs.plist"]);
});

test("copyPlistKeys: a copy with no matching source leaves no temp file", () => {
  const folder = tempFolder();
  const plist = join(folder, "prefs.plist");
  writePlist(plist, baseData("Src"));

  const res = copyPlistKeys(plist, SUFFIXES, "Missing", "Dst");

  assert.equal(res.ok, false);
  assert.deepEqual(folderFiles(folder), ["prefs.plist"]);
});

test("plist file helpers round trip a plist written by the test", () => {
  const folder = tempFolder();
  const plist = join(folder, "prefs.plist");
  const data = baseData("Src");
  writePlist(plist, data);
  assert.deepEqual(readPlist(plist), data);
  writeFileSync(join(folder, "other.txt"), "x");
  assert.deepEqual(folderFiles(folder), ["other.txt", "prefs.plist"]);
});