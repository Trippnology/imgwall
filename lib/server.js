import { createReadStream } from "node:fs";
import { extname } from "node:path";
import { spawn } from "node:child_process";
import { networkInterfaces } from "node:os";
import Hapi from "@hapi/hapi";
import sharp from "sharp";
import signale from "signale";
import { buildShell } from "./shell.js";

const { Signale } = signale;

const BATCH_SIZE = 25;
const THUMB_WIDTH = 400;
const LRU_MAX = 2000;
const serverLog = new Signale({
  scope: "server",
  stream: process.stdout,
  config: { displayLabel: false },
});

const MIME = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

class LRU {
  #map = new Map();
  #max;
  constructor(max) {
    this.#max = max;
  }
  get(key) {
    if (!this.#map.has(key)) return undefined;
    const value = this.#map.get(key);
    this.#map.delete(key);
    this.#map.set(key, value);
    return value;
  }
  set(key, value) {
    if (this.#map.has(key)) this.#map.delete(key);
    this.#map.set(key, value);
    if (this.#map.size > this.#max) {
      this.#map.delete(this.#map.keys().next().value);
    }
  }
}

const thumbCache = new LRU(LRU_MAX);
const iconCache = new Map(); // size -> png buffer

const ICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <rect width="512" height="512" rx="96" fill="#111111"/>
  <g fill="#4a9d8f">
    <rect x="96"  y="96"  width="140" height="100" rx="16"/>
    <rect x="276" y="96"  width="140" height="160" rx="16"/>
    <rect x="96"  y="216" width="140" height="200" rx="16"/>
    <rect x="276" y="276" width="140" height="140" rx="16"/>
  </g>
</svg>`;

async function icon(size) {
  if (!iconCache.has(size)) {
    const buf = await sharp(Buffer.from(ICON_SVG))
      .resize(size, size)
      .png()
      .toBuffer();
    iconCache.set(size, buf);
  }
  return iconCache.get(size);
}

export async function startServer({ images, port, lan = false, autoscroll = 0, animation = true, loop = true }) {
  const server = Hapi.server({
    port: port ?? 0,
    host: lan ? "0.0.0.0" : "localhost",
    routes: { cors: false },
  });

  const byId = new Map(images.map((img, id) => [id, img]));
  const shell = buildShell({ autoscroll });

  server.route([
    {
      method: "GET",
      path: "/",
      handler: () => shell,
    },
    {
      method: "GET",
      path: "/api/images",
      handler: async (request) => {
        const offset = Math.max(0, parseInt(request.query.offset ?? "0", 10) || 0);
        const limit = Math.min(500, Math.max(1, parseInt(request.query.limit ?? String(BATCH_SIZE), 10) || BATCH_SIZE));
        // Dimensions are read once per image (header-only) and cached on
        // the record — the client reserves exact space via aspect-ratio,
        // so document height is truthful the moment a batch appends and
        // lazy thumb loading can never clamp the scroll range.
        const batch = [];
        // When looping, the index wraps with modulo so the wall supply
        // is infinite — the client keeps its offset climbing and the
        // same stable ids come round again (thumbs stay cache-hot).
        for (let i = 0; i < limit; i++) {
          const idx = loop ? (offset + i) % images.length : offset + i;
          if (!loop && idx >= images.length) break;
          const img = images[idx];
          if (!img.dims) {
            img.dims = await sharp(img.path)
              .metadata()
              .then((m) => {
                // EXIF orientations 5-8 are 90° rotations: thumbs are
                // auto-rotated, so report the post-rotation aspect.
                const swap = (m.orientation ?? 1) >= 5;
                return { w: swap ? m.height : m.width, h: swap ? m.width : m.height };
              })
              .catch(() => ({ w: 4, h: 3 }));
          }
          batch.push({
            id: idx,
            name: img.name,
            file: img.file,
            w: img.dims.w,
            h: img.dims.h,
          });
        }
        return { total: images.length, offset, limit, loop, images: batch };
      },
    },
    {
      method: "GET",
      path: "/manifest.webmanifest",
      handler: (request, h) =>
        h
          .response({
            name: "Image Wall",
            short_name: "Images",
            description: "Infinite-scroll masonry image gallery",
            start_url: "/",
            scope: "/",
            display: "standalone",
            orientation: "any",
            background_color: "#111111",
            theme_color: "#111111",
            icons: [
              { src: "/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
              { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
              { src: "/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
            ],
          })
          .type("application/manifest+json"),
    },
    {
      method: "GET",
      path: "/icon-{size}.png",
      handler: async (request, h) => {
        const size = parseInt(request.params.size, 10);
        if (![192, 512].includes(size)) return h.response("Not found").code(404);
        return h.response(await icon(size)).type("image/png");
      },
    },
    {
      method: "GET",
      path: "/img/{id}",
      handler: (request, h) => {
        const img = byId.get(parseInt(request.params.id, 10));
        if (!img) return h.response("Not found").code(404);
        return h
          .response(createReadStream(img.path))
          .type(MIME[extname(img.path).toLowerCase()] ?? "application/octet-stream");
      },
    },
    {
      method: "GET",
      path: "/thumb/{id}",
      handler: async (request, h) => {
        const id = parseInt(request.params.id, 10);
        const img = byId.get(id);
        if (!img) return h.response("Not found").code(404);

        const animated =
          animation && [".gif", ".webp"].includes(extname(img.path).toLowerCase());
        let buf = thumbCache.get(id);
        if (!buf) {
          const pipeline = sharp(img.path, animated ? { animated: true } : {})
            .rotate()
            .resize({ width: THUMB_WIDTH, withoutEnlargement: true });
          buf = await (animated
            ? pipeline.webp({ quality: 75 })
            : pipeline.jpeg({ quality: 75, mozjpeg: true })
          ).toBuffer();
          thumbCache.set(id, buf);
        }
        return h.response(buf).type(animated ? "image/webp" : "image/jpeg");
      },
    },
  ]);

  await server.start();

  const { port: boundPort } = server.info;
  serverLog.success("Image wall served at http://localhost:%d (Ctrl+C to stop)", boundPort);
  if (lan) {
    const lanUrls = lanAddresses().map((ip) => `http://${ip}:${boundPort}`);
    for (const url of lanUrls) serverLog.success("also on LAN at %s", url);
  }
  openBrowser(`http://localhost:${boundPort}`);

  return server;
}

function lanAddresses() {
  const out = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const ni of list ?? []) {
      if (ni.family === "IPv4" && !ni.internal) out.push(ni.address);
    }
  }
  return out;
}

function openBrowser(url) {
  const platform = process.platform;
  const cmd = platform === "win32" ? "cmd" : platform === "darwin" ? "open" : "xdg-open";
  const args = platform === "win32" ? ["/c", "start", "", url] : [url];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore" });
    child.on("error", () => {}); // e.g. no xdg-open on headless Linux
    child.unref();
  } catch {
    // spawn sync errors (bad args) — never kill a running server
  }
}
