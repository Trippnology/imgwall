import { readdir, stat } from "node:fs/promises";
import { join, extname, basename, relative } from "node:path";
import signale from "signale";

const IMAGE_EXTS = new Set([".jpg", ".jpeg", ".png", ".gif", ".webp"]);
const { Signale } = signale;

export async function scan(dir, { recursive = false, sort = "random", excludeDirs = [] } = {}) {
  const dirStat = await stat(dir).catch(() => {
    throw new Error(`Directory not found: "${dir}"`);
  });
  if (!dirStat.isDirectory()) {
    throw new Error(`Not a directory: "${dir}"`);
  }

  const files = [];
  const dirs = new Set();
  const excluded = new Set(excludeDirs);
  let skipped = 0;

  // Interactive mode overwrites one console line in place, giving live
  // feedback (current dir + running count) without flooding scrollback.
  // Signale writes progress to stderr; skip it entirely when that isn't
  // a TTY so piped output stays clean.
  const progress = new Signale({
    interactive: true,
    scope: "scan",
    config: { displayLabel: false },
  });

  function report(current) {
    if (!process.stderr.isTTY) return;
    progress.await(
      "Scanning %s — %d image%s found",
      relative(dir, current) || ".",
      files.length,
      files.length === 1 ? "" : "s"
    );
  }

  async function walk(current) {
    dirs.add(current);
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
  }

  await walk(dir);
  sortImages(files, sort);
  // Wipe the live "Scanning…" line so the finished message replaces it
  // instead of stacking below a stale dir.
  if (process.stderr.isTTY) {
    process.stderr.cursorTo(0);
    process.stderr.clearLine(0);
  }
  const summary = new Signale({
    scope: "scan",
    stream: process.stdout,
    config: { displayLabel: false },
  });
  summary.complete(
    `Found ${files.length} image${files.length === 1 ? "" : "s"} ` +
      `in ${dirs.size} director${dirs.size === 1 ? "y" : "ies"}` +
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
