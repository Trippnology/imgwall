import { readdir, stat } from "node:fs/promises";
import { join, extname, basename, relative, resolve } from "node:path";
import signale from "signale";

const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);
const { Signale } = signale;

export async function scan(dirs, { recursive = false, sort = "random", excludeDirs = [] } = {}) {
  // Accepts a single path or a comma-split list; resolve() normalizes
  // relative paths and trailing slashes, the Set drops duplicates.
  const roots = [...new Set([dirs].flat().map((s) => s.trim()).filter(Boolean).map((s) => resolve(s)))];

  for (const root of roots) {
    const dirStat = await stat(root).catch(() => {
      throw new Error(`Directory not found: "${root}"`);
    });
    if (!dirStat.isDirectory()) {
      throw new Error(`Not a directory: "${root}"`);
    }
  }

  const files = [];
  const seen = new Set();
  const excluded = new Set(excludeDirs);
  let skipped = 0;

  // Interactive mode overwrites one console line in place, giving live
  // feedback (current dir + running count) without flooding scrollback.
  // Progress goes to stdout; skip it entirely when that isn't a TTY so
  // piped output stays clean (only the final "Found …" line is emitted).
  const progress = new Signale({
    interactive: true,
    scope: "scan",
    stream: process.stdout,
    config: { displayLabel: false },
  });

  let rootLabel = roots[0];
  function report(current) {
    if (!process.stdout.isTTY) return;
    progress.await(
      "Scanning %s — %d image%s found",
      relative(rootLabel, current) || ".",
      files.length,
      files.length === 1 ? "" : "s"
    );
  }

  async function walk(current) {
    // Overlapping roots (e.g. /a and /a/sub) must not yield duplicates.
    if (seen.has(current)) return;
    seen.add(current);
    report(current);
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        // Unreadable or vanished subdir: skip, don't kill the scan.
        if (recursive && !excluded.has(entry.name))
          await walk(full).catch(() => {
            skipped++;
          });
      } else if (IMAGE_EXTS.has(extname(entry.name).toLowerCase())) {
        const info = await stat(full).catch(() => null);
        if (!info) {
          skipped++; // raced a delete mid-walk
          continue;
        }
        files.push({
          name: basename(entry.name, extname(entry.name)),
          file: entry.name,
          path: full,
          mtime: info.mtimeMs,
          size: info.size,
        });
        if (files.length % 100 === 0) report(current);
      }
    }
    report(current); // refresh with the dir's final count
  }

  for (const root of roots) {
    rootLabel = root;
    await walk(root);
  }
  sortImages(files, sort);
  // progress.complete runs on the same interactive logger, so signale
  // overwrites the live "Scanning…" line with the finished message.
  progress.complete(
    `Found ${files.length} image${files.length === 1 ? "" : "s"} ` +
      `in ${seen.size} director${seen.size === 1 ? "y" : "ies"}` +
      (skipped ? `, skipped ${skipped} unreadable entr${skipped === 1 ? "y" : "ies"}` : "") +
      `.`
  );
  return files;
}

function sortImages(list, mode) {
  switch (mode) {
    case "name-asc":
      list.sort((a, b) => a.file.localeCompare(b.file, undefined, { numeric: true }));
      break;
    case "name-des":
      list.sort((a, b) => b.file.localeCompare(a.file, undefined, { numeric: true }));
      break;
    case "date-asc":
      list.sort((a, b) => a.mtime - b.mtime);
      break;
    case "date-des":
      list.sort((a, b) => b.mtime - a.mtime);
      break;
    default:
      shuffle(list);
  }
}

function shuffle(list) {
  for (let i = list.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [list[i], list[j]] = [list[j], list[i]];
  }
}
