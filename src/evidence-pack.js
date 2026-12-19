import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** Recursively lists files under `dir` as POSIX-style paths relative to `root`. */
function listFiles(root, dir = root) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return listFiles(root, full);
    return entry.isFile() ? [path.relative(root, full).split(path.sep).join("/")] : [];
  });
}

function sha256File(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

/**
 * Writes a tamper-evident `SHA256SUMS.txt` ("<sha256>  <file>" per line, `sha256sum -c` compatible)
 * covering the files in `runDir` that pass `fileFilter`. The manifest never lists itself.
 */
export function writeEvidenceManifest(runDir, { fileFilter = () => true, outFile = "SHA256SUMS.txt" } = {}) {
  const entries = listFiles(runDir)
    .filter((file) => file !== outFile && fileFilter(file))
    .sort((a, b) => a.localeCompare(b))
    .map((file) => ({ file, sha256: sha256File(path.join(runDir, file)) }));

  const manifestPath = path.join(runDir, outFile);
  const body = entries.map(({ file, sha256 }) => `${sha256}  ${file}\n`).join("");
  fs.writeFileSync(manifestPath, body, "utf8");
  return { manifestPath, count: entries.length, entries };
}
