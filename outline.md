# Image Wall

Serves an infinite-scroll masonry gallery of all images in a directory.
Clicking a thumbnail opens the full-size image in Fancybox with the usual
controls (chevrons, arrow keys, scroll).

## CLI options

Use the commander module.

- `-d, --directory` — comma-separated directories to scan (default: current working directory)
- `-s, --sort` — `random` (default), `name-asc`, `name-des`, `date-asc`, `date-des`
- `-r, --recursive` — include subdirectories (default: top-level only)
- `--port` — default: random free port picked by OS
- `-l, --lan` — listen on all network interfaces (default: localhost only)
- `-a, --autoscroll [rate]` — auto-scroll the wall at rate px/sec
  (default 50); pauses on user input (5s idle resumes) and while the
  lightbox is open
- `--no-loop` — stop at the end of the image list instead of looping
  forever (default: loop)

## Scanning

- Extensions: `.jpg .jpeg .png .gif .webp` (case-insensitive)
- Date sort uses file mtime
- File list + metadata (name, path, mtime) loaded once at startup;
  sort/shuffle applied once then held in memory — random order stays
  stable for the life of the server so infinite scroll doesn't skip/dupe

## Server (hapi, ESM, Node 18+)

Everything in memory; nothing written to disk.

Binds `localhost` by default; `-l, --lan` binds all interfaces (`0.0.0.0`)
— reachable from the local network — and startup prints LAN URLs too.

- `GET /` — HTML shell (inline CSS/JS, no static files)
- `GET /manifest.webmanifest` — PWA manifest (`display: standalone`)
  so Android "Add to Home screen" opens without browser chrome;
  icons are sharp-generated PNGs served from memory
  (`/icon-192.png`, `/icon-512.png`, incl. maskable)
- `GET /api/images?offset=&limit=` — JSON batch of image metadata
  (batch size 25); client appends for infinite scroll. Unless disabled
  via `--no-loop`, the index wraps with modulo once the list is
  exhausted — same ids (and cache-hot thumbs) come round again, and the
  response's `loop:true` tells the client to keep scrolling forever
- `GET /img/:id` — full-size image stream
- `GET /thumb/:id` — thumbnail generated on demand via sharp
  (~400px wide, JPEG), cached in memory LRU (cap ~2000 entries)

## Client (inline in HTML shell)

- Masonry layout via JS column allocator (flex columns, append each
  item to the shortest column) — new items slot into the staggered
  gaps and existing items never move
- Infinite scroll via IntersectionObserver sentinel → fetch next batch
- Virtualized scrolling: anchors more than 2 viewports above the
  viewport are detached (height cached, per-column spacer preserves
  layout) and re-inserted on scroll up; passes are gated by scroll
  distance with per-frame caps so cost stays constant with depth
- Lazy-load thumbnails (`loading="lazy"`)
- Fancybox v5 (vanilla, no jQuery) lightbox: chevrons, arrow keys,
  mousewheel scroll through images; carousel built from the full
  loaded gallery, unaffected by virtualization trimming
- On server start: auto-open default browser at served URL

## Errors

- Missing/invalid directory → clear CLI error, exit 1
- Directory with zero images → error message, exit 1

## Dependencies

commander, hapi, sharp
