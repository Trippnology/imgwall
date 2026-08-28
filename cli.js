#!/usr/bin/env node

import { exit } from "node:process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { program } from "commander";
import { scan } from "./lib/scan.js";
import { startServer } from "./lib/server.js";
import { logo } from "./lib/logo.js";

const { version } = JSON.parse(
  readFileSync(join(dirname(fileURLToPath(import.meta.url)), "package.json")),
);

program
  .name("imgwall")
  .description("Infinite-scroll masonry image gallery server")
  .version(version)
  .option(
    "-d, --directory <dirs>",
    "comma-separated directories to scan",
    process.cwd(),
  )
  .option(
    "-e, --exclude-dirs <dirs>",
    "comma-separated subdirectory names to exclude (use with -r)",
  )
  .option(
    "-s, --sort <mode>",
    "random | name-asc | name-des | date-asc | date-des",
    "random",
  )
  .option("-r, --recursive", "include subdirectories", false)
  .option(
    "-a, --autoscroll [rate]",
    "auto-scroll the wall (rate in px/sec, default 50)",
  )
  .option("-p, --port <number>", "port (default: random free port)")
  .option("-l, --lan", "listen on all network interfaces (reachable from LAN)")
  .option(
    "--auth",
    "require a session token in the URL to view the wall (generated at startup)",
  )
  .option("--no-animation", "flatten animated images to static thumbnails")
  .option(
    "--no-loop",
    "stop at the end of the image list instead of looping forever",
  );

program.parse();
const opts = program.opts();

if (
  !["random", "name-asc", "name-des", "date-asc", "date-des"].includes(
    opts.sort,
  )
) {
  console.error(
    `Invalid sort mode "${opts.sort}". Use random, name-asc, name-des, date-asc or date-des.`,
  );
  exit(1);
}

const port = opts.port !== undefined ? Number(opts.port) : undefined;
if (
  port !== undefined &&
  !(Number.isInteger(port) && port >= 0 && port <= 65535)
) {
  console.error(
    `Invalid port "${opts.port}". Use an integer between 0 and 65535.`,
  );
  exit(1);
}

const AUTOSCROLL_DEFAULT = 50; // px/sec
let autoscroll = 0;
if (opts.autoscroll !== undefined) {
  autoscroll =
    opts.autoscroll === true ? AUTOSCROLL_DEFAULT : Number(opts.autoscroll);
  if (!Number.isFinite(autoscroll) || autoscroll <= 0) {
    console.error(
      `Invalid autoscroll rate "${opts.autoscroll}". Use a positive number (px/sec).`,
    );
    exit(1);
  }
}

let images;
const directories = opts.directory
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
try {
  const excludeDirs =
    opts.excludeDirs !== undefined
      ? opts.excludeDirs
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  console.log(logo());
  images = await scan(directories, {
    recursive: opts.recursive,
    sort: opts.sort,
    excludeDirs,
  });
} catch (err) {
  console.error(err.message);
  exit(1);
}

if (images.length === 0) {
  console.error(`No images found in "${directories.join(", ")}".`);
  exit(1);
}

await startServer({
  images,
  port,
  lan: opts.lan,
  autoscroll,
  animation: opts.animation,
  loop: opts.loop,
  auth: opts.auth,
});
