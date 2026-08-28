import { createReadStream } from "node:fs";
import { extname } from "node:path";
import { spawn } from "node:child_process";
import { networkInterfaces } from "node:os";
import { randomBytes, timingSafeEqual } from "node:crypto";
import Hapi from "@hapi/hapi";
import sharp from "sharp";
import signale from "signale";
import { buildShell } from "./shell.js";

const { Signale } = signale;

const BATCH_SIZE = 25;
const THUMB_WIDTH = 400;
const LRU_MAX = 2000;
// 30 days: a phone/kiosk PWA keeps working across sessions without
// re-entering the auth URL. The token rotates every run, so the cookie
// dies with the server that issued it anyway.
const AUTH_COOKIE = {
  name: "imgwall_auth",
  // isSecure:false — served over plain HTTP on the LAN; a Secure cookie
  // would be silently dropped by browsers.
  options: {
    ttl: 30 * 24 * 60 * 60 * 1000,
    isSecure: false,
    isHttpOnly: true,
    isSameSite: "Lax",
    path: "/",
  },
};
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

export async function startServer({ images, port, lan = false, autoscroll = 0, animation = true, loop = true, auth = false }) {
  const server = Hapi.server({
    port: port ?? 0,
    host: lan ? "0.0.0.0" : "localhost",
    routes: { cors: false },
  });

  // Per-run cache version: /img and /thumb URLs carry it as ?v= so a
  // restart (random sort reshuffles ids) can never serve a stale cached
  // thumb under a recycled id.
  const version = randomBytes(8).toString("hex");
  // Session token for --auth. Rotates every run: an old bookmarked
  // ?auth= URL (and the cookie it minted) dies with the server.
  const token = auth ? randomBytes(16).toString("hex") : null;

  const byId = new Map(images.map((img, id) => [id, img]));
  const shell = buildShell({ autoscroll, version });

  if (auth) {
    server.ext("onPreAuth", (request, h) => {
      const q = request.query.auth;
      if (
        typeof q === "string" &&
        q.length === token.length &&
        timingSafeEqual(Buffer.from(q), Buffer.from(token))
      ) {
        if (request.path === "/") {
          // Trade the URL token for a cookie, then strip it from the
          // address bar and history. (Lifecycle exts short-circuiting
          // the handler need .takeover().)
          return h
            .response()
            .redirect("/")
            .state(AUTH_COOKIE.name, token, AUTH_COOKIE.options)
            .takeover();
        }
        h.state(AUTH_COOKIE.name, token, AUTH_COOKIE.options);
        return h.continue;
      }
      if (request.state[AUTH_COOKIE.name] === token) return h.continue;
      // Plain 401 — never echo the token in the body.
      return h.response("Unauthorized").code(401).type("text/plain").takeover();
    });
  }

  server.route([
    {
      method: "GET",
      path: "/",
      handler: (request, h) => h.response(shell).header("cache-control", "no-store"),
    },
    {
      method: "GET",
      path: "/api/images",
      handler: async (request, h) => {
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
        return h
          .response({ total: images.length, offset, limit, loop, images: batch })
          .header("cache-control", "no-store");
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
              { src: "/icon-192.png?v=" + version, sizes: "192x192", type: "image/png", purpose: "any" },
              { src: "/icon-512.png?v=" + version, sizes: "512x512", type: "image/png", purpose: "any" },
              { src: "/icon-512.png?v=" + version, sizes: "512x512", type: "image/png", purpose: "maskable" },
            ],
          })
          .type("application/manifest+json")
          .header("cache-control", "public, max-age=31536000, immutable"),
    },
    {
      method: "GET",
      path: "/icon-{size}.png",
      handler: async (request, h) => {
        const size = parseInt(request.params.size, 10);
        if (![192, 512].includes(size)) return h.response("Not found").code(404);
        return h
          .response(await icon(size))
          .type("image/png")
          .header("cache-control", "public, max-age=31536000, immutable");
      },
    },
    {
      method: "GET",
      path: "/img/{id}",
      handler: (request, h) => {
        const img = byId.get(parseInt(request.params.id, 10));
        if (!img) return h.response("Not found").code(404);
        // Source mtime+size is a free strong validator (scan already
        // captured both) — after max-age lapses, revisits revalidate
        // with a tiny 304 instead of re-downloading the file.
        return h
          .response(createReadStream(img.path))
          .type(MIME[extname(img.path).toLowerCase()] ?? "application/octet-stream")
          .etag(`"${img.mtime}-${img.size}"`)
          .header("cache-control", "public, max-age=86400");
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
        return h
          .response(buf)
          .type(animated ? "image/webp" : "image/jpeg")
          .etag(`"thumb-${img.mtime}-${img.size}"`)
          .header("cache-control", "public, max-age=86400");
      },
    },
  ]);

  await server.start();

  const { port: boundPort } = server.info;
  const authPart = auth ? "/?auth=" + token : "";
  serverLog.success("Image wall served at http://localhost:%d%s", boundPort, authPart);
  if (lan) {
    const lanUrls = lanAddresses().map((ip) => `http://${ip}:${boundPort}${authPart}`);
    for (const url of lanUrls) serverLog.success("also on LAN at %s", url);
  }
  openBrowser(`http://localhost:${boundPort}${authPart}`);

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
