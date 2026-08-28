export function buildShell({ autoscroll = 0, version = "" } = {}) {
return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Image Wall</title>
<link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/@fancyapps/ui@5/dist/fancybox/fancybox.css">
<link rel="manifest" href="/manifest.webmanifest?v=${version}">
<link rel="icon" type="image/png" sizes="192x192" href="/icon-192.png?v=${version}">
<link rel="apple-touch-icon" href="/icon-192.png?v=${version}">
<meta name="theme-color" content="#111111">
<meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
<style>
  :root { color-scheme: dark; }
  /* Firefox scroll anchoring compensates for our trim/restore spacer
     mutations above the viewport by adjusting scroll position — which
     cancels programmatic autoscroll mid-wall. We manage scroll ourselves. */
  html { overflow-anchor: none; }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: #111;
    color: #eee;
    font-family: system-ui, sans-serif;
  }
  #grid {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    padding: 8px 8px 0;
  }
  .col { flex: 1 1 0; min-width: 0; }
  .spacer { width: 100%; }
  .col a {
    display: block;
    margin-bottom: 8px;
    /* NOTE: content-visibility: auto lived here. It defers layout of
       below-viewport items, and the browser then clamps PROGRAMMATIC
       scroll to the last laid-out extent — while user scroll forces
       layout on demand. That gap froze autoscroll mid-wall (content
       below, scroll range stuck short). Trim/restore virtualization
       already bounds the DOM, so real layout is affordable. */
  }
  .col img {
    display: block;
    width: 100%;
    height: auto;
    border-radius: 4px;
    transition: opacity 0.2s;
    background: #222;
  }
  .col img:hover { opacity: 0.85; }
  #status {
    text-align: center;
    padding: 24px;
    color: #888;
  }
</style>
</head>
<body>
<div id="grid"></div>
<div id="status">Loading…</div>
<div id="sentinel"></div>

<script src="https://cdn.jsdelivr.net/npm/@fancyapps/ui@5/dist/fancybox/fancybox.umd.js"></script>
<script type="module">
  const grid = document.getElementById("grid");
  const status = document.getElementById("status");
  const BATCH = 25;
  const GAP = 8;
  // Per-run cache version from the server — appended to /img and /thumb
  // URLs so the browser's 1-day cache can never outlive this run.
  const VERSION = "${version}";
  let offset = 0;
  let total = Infinity;
  let loading = false;
  const gallery = new Map(); // id -> meta
  const galleryOrder = [];   // ids in wall order, drives the lightbox
  const placed = []; // ordered anchors, for column rebuilds

  // --- Masonry: JS column allocator ----------------------------------
  // Each item is appended to the currently-shortest column. New items
  // slot into the staggered gaps; existing items never move.
  let cols = [];
  let colHeights = [];
  let colWidths = []; // cached at buildCols — exact slot heights need it
  const SPACERS = new Map(); // col -> spacer div (replaces trimmed items)
  const colAnchors = [];     // per column: anchors currently in the DOM
  const removedStack = [];   // per column: detached anchors (LIFO restore)

  function columnCount() {
    const w = window.innerWidth;
    if (w <= 500) return 1;
    if (w <= 800) return 2;
    if (w <= 1100) return 3;
    if (w <= 1400) return 4;
    return 5;
  }

  function shortestCol() {
    let best = 0;
    for (let i = 1; i < colHeights.length; i++) {
      if (colHeights[i] < colHeights[best]) best = i;
    }
    return best;
  }

  function buildCols() {
    cols = [];
    colHeights = new Array(columnCount()).fill(0);
    colAnchors.length = 0;
    removedStack.length = 0;
    grid.textContent = "";
    for (let i = 0; i < colHeights.length; i++) {
      const col = document.createElement("div");
      col.className = "col";
      const spacer = document.createElement("div");
      spacer.className = "spacer";
      spacer.style.height = "0px";
      col.appendChild(spacer);
      SPACERS.set(col, spacer);
      grid.appendChild(col);
      cols.push(col);
      colAnchors.push([]);
      removedStack.push([]);
    }
    colWidths = cols.map((c) => c.clientWidth); // one read per rebuild
  }

  function place(anchor) {
    const c = shortestCol();
    anchor.dataset.col = c;
    cols[c].appendChild(anchor);
    colAnchors[c].push(anchor);
    // Slot height is exact from server-known dimensions — aspect-ratio
    // reserves the box, so layout never shifts when the thumb loads.
    const h = Math.round((colWidths[c] * +anchor.dataset.rh) / +anchor.dataset.w) + GAP;
    anchor.dataset.h = h; // slot height (incl GAP) for trim/restore
    colHeights[c] += h;
  }

  function relayout() {
    buildCols();
    for (const anchor of placed) place(anchor);
  }

  // --- Virtualization: trim above viewport, restore on scroll up ------
  // Detached anchors leave an exact-height spacer so nothing below
  // shifts and the column allocator's bookkeeping stays valid.
  // Measure-then-mutate: all rects are read BEFORE any DOM write, so a
  // pass costs at most one forced layout instead of one per anchor.
  function trimAboveViewport() {
    const limit = -window.innerHeight * 2; // 2 viewports of look-back
    let moved = 0;
    // Measure every column BEFORE mutating any of them — a read after
    // a write forces layout, so interleaving would cost one forced
    // layout per column instead of one per pass.
    const cuts = cols.map((_col, c) => {
      const list = colAnchors[c];
      let cut = 0;
      while (cut < list.length && list[cut].getBoundingClientRect().bottom < limit) cut++;
      return cut;
    });
    for (let c = 0; c < cols.length; c++) {
      const cut = cuts[c];
      if (cut === 0) continue;
      moved += cut;
      const list = colAnchors[c];
      let removedH = 0;
      for (let i = 0; i < cut; i++) {
        const a = list[i];
        const h = a.offsetHeight + GAP;
        a.dataset.h = h;
        removedH += h;
        a.remove();
        removedStack[c].push(a);
      }
      list.splice(0, cut);
      const sp = SPACERS.get(cols[c]);
      sp.style.height = parseFloat(sp.style.height) + removedH + "px";
    }
    return moved;
  }

  function restoreAboveViewport() {
    // Hysteresis: trim removes content more than 2 viewports above the
    // viewport, leaving content starting at ~ -2vh. Restore only fires
    // when that start creeps above -1.5vh (user scrolled up) and fills
    // to +1.5vh. The gap means trim and restore never fight (no
    // insert/remove thrash at equilibrium).
    const FIRE = -window.innerHeight * 1.5;
    const limit = window.innerHeight * 1.5;
    let moved = 0;
    for (let c = 0; c < cols.length; c++) {
      const stack = removedStack[c];
      if (!stack.length) continue;
      const sp = SPACERS.get(cols[c]);
      // Restored anchors land at the spacer's BOTTOM edge (they stack
      // downward from where the removed block ended) — NOT its top,
      // which sits at the column top and is always ~ -scrollY.
      const spBottom = sp.getBoundingClientRect().bottom;
      if (spBottom <= FIRE) continue; // equilibrium — nothing to do
      let count = 0;
      let restoredH = 0;
      while (
        count < stack.length &&
        spBottom + restoredH < limit &&
        restoredH < window.innerHeight * 4 // cap per frame
      ) {
        restoredH += +stack[stack.length - 1 - count].dataset.h;
        count++;
      }
      if (count === 0) continue;
      moved += count;
      sp.style.height = parseFloat(sp.style.height) - restoredH + "px";
      for (let i = 0; i < count; i++) {
        const a = stack.pop();
        cols[c].insertBefore(a, colAnchors[c][0] ?? null);
        colAnchors[c].unshift(a);
      }
    }
    return moved;
  }

  // --- Scroll handling ---------------------------------------------------
  // Passes are gated by scroll distance: autoscroll emits a scroll event
  // every frame, and running rect reads each time forces layout per
  // frame — the deeper the wall, the worse the stutter. Instead, only
  // run a pass after scrolling half a viewport; the catch-up loop keeps
  // working (capped per frame) after big jumps like Home/End.
  function trimPass() {
    return trimAboveViewport() + restoreAboveViewport();
  }

  let ticking = false;
  let lastTrimY = -Infinity;
  window.addEventListener("scroll", () => {
    if (ticking) return;
    const y = window.scrollY;
    if (Math.abs(y - lastTrimY) < window.innerHeight / 2) return;
    lastTrimY = y;
    ticking = true;
    let guard = 0; // a pass that keeps moving shouldn't spin forever
    requestAnimationFrame(function pass() {
      const moved = trimPass();
      ticking = false;
      if (moved > 0 && ++guard < 10) requestAnimationFrame(pass); // catch-up
    });
  }, { passive: true });

  let resizeTimer;
  window.addEventListener("resize", () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (cols.length !== columnCount()) {
        relayout();
        lastTrimY = window.scrollY;
        trimPass(); // relayout reattaches everything — trim to window
      }
      watchSentinel();
      checkZone();
    }, 200);
  });

  // --- Infinite scroll ------------------------------------------------
  let onWallGrew = null; // autoscroll sets this to refresh cached height
  let retries = 0;
  async function loadBatch() {
    if (loading || offset >= total) return;
    loading = true;
    status.textContent = "Loading…";
    try {
      // A hung request (stalled connection under heavy thumb traffic)
      // would pin loading=true forever and starve every restart path.
      const res = await fetch("/api/images?offset=" + offset + "&limit=" + BATCH, {
        signal: AbortSignal.timeout(20000),
      });
      const data = await res.json();
      // Looping walls report loop:true — the supply is infinite, so the
      // client's own total becomes Infinity (guards in loadBatch,
      // checkZone, the watchdog and autoscroll's atEnd all key off it
      // and then simply never fire their end-of-wall branch).
      total = data.loop ? Infinity : data.total;
      for (const img of data.images) {
        gallery.set(img.id, img);
        galleryOrder.push(img.id);
        const a = document.createElement("a");
        a.href = "/img/" + img.id + "?v=" + VERSION;
        a.dataset.id = img.id;
        a.dataset.w = img.w;
        a.dataset.rh = img.h; // raw height (dataset.h = slot height)
        // Exact box from server-known dimensions — no 300px estimates,
        // no height corrections on load, no lazy-load scroll clamps.
        a.style.aspectRatio = img.w + " / " + img.h;
        const el = document.createElement("img");
        el.src = "/thumb/" + img.id + "?v=" + VERSION;
        el.alt = img.file;
        el.loading = "lazy";      // don't fetch/decode offscreen thumbs
        el.decoding = "async";    // decode off the main thread
        a.appendChild(el);
        placed.push(a);
        place(a);
      }
      offset += data.images.length;
      retries = 0;
      status.textContent =
        total === Infinity ? offset + " loaded"
        : offset >= total ? ""
        : offset + " / " + total;
      onWallGrew?.();
    } catch (err) {
      status.textContent = "Error loading images";
      console.error(err);
      // The sentinel may still sit inside the trigger zone — retrying
      // instantly would spin hard on a persistent failure. Back off
      // (capped at 30s); loading must be false again or the scheduled
      // checkZone would early-return and never retry.
      loading = false;
      setTimeout(checkZone, Math.min(1000 * 2 ** retries++, 30000));
      return;
    }
    loading = false;
    // Observer callbacks only fire on crossings — if the sentinel is
    // still inside the trigger zone after this batch (tall windows,
    // resize), keep loading until it isn't.
    checkZone();
  }

  // Trigger zone = viewport + 100vh rootMargin = 2x innerHeight from top
  function checkZone() {
    if (loading || offset >= total) return;
    const top = document.getElementById("sentinel").getBoundingClientRect().top;
    if (top < window.innerHeight * 2) loadBatch();
  }

  function maybeLoad(entries) {
    if (entries && !entries[0].isIntersecting) return;
    checkZone();
  }

  // rootMargin only accepts px/% — derive 100vh in px, rebuild on resize
  let observer;
  function watchSentinel() {
    observer?.disconnect();
    observer = new IntersectionObserver(maybeLoad, {
      rootMargin: window.innerHeight + "px",
    });
    observer.observe(document.getElementById("sentinel"));
  }

  watchSentinel();
  buildCols();
  loadBatch();

  // Watchdog: the observer only fires on zone crossings, so any state
  // where the sentinel already sits inside the trigger zone with no
  // batch in flight (pinned autoscroll, missed events, retry landing
  // out of zone) would stall the wall until a manual scroll creates a
  // crossing. One cheap rect read per second closes every such gap.
  setInterval(() => {
    if (!loading && offset < total) checkZone();
  }, 1000);

  // Lightbox is built from the full loaded gallery (galleryOrder), not
  // the DOM — virtualization trims anchors but the carousel stays whole.
  grid.addEventListener("click", (e) => {
    const a = e.target.closest("a[data-id]");
    if (!a) return;
    e.preventDefault();
    const startIndex = galleryOrder.indexOf(+a.dataset.id);
    const slides = galleryOrder.map((id) => ({
      src: "/img/" + id + "?v=" + VERSION,
      caption: gallery.get(id).file,
    }));
    new Fancybox(slides, {
      startIndex,
      Toolbar: { display: { left: [], middle: [], right: ["close"] } },
      wheel: "slide",
    });
  });

  // --- Autoscroll -------------------------------------------------------
  const AUTOSCROLL = ${autoscroll}; // px/sec; 0 = off
  if (AUTOSCROLL > 0) {
    let paused = false;
    let last = performance.now();
    let idle;
    let wallHeight = document.body.scrollHeight; // cached — reading the
    // live property every frame forces layout whenever anything's dirty
    const pause = () => {
      paused = true; // user took over…
      clearTimeout(idle);
      idle = setTimeout(() => (paused = false), 5000); // …resume after 5s idle
    };
    ["wheel", "touchstart", "keydown"].forEach((ev) =>
      window.addEventListener(ev, pause, { passive: true })
    );
    onWallGrew = () => (wallHeight = document.body.scrollHeight);
    window.addEventListener("resize", onWallGrew);
    let lastKick = 0;
    function step(now) {
      try {
        // Cap the catch-up jump, don't crawl: under heavy decode load
        // rAF frames can arrive seconds apart — a tight cap (0.1s)
        // turns those gaps into a stalled crawl of a few px per frame.
        const dt = Math.min((now - last) / 1000, 0.5);
        last = now;
        const lightboxOpen = document.documentElement.classList.contains("with-fancybox"); // O(1), no DOM scan
        let atEnd =
          window.scrollY + window.innerHeight >= wallHeight - 1 &&
          offset >= total;
        if (atEnd) {
          // Image loads inflate/deflate the wall after wallHeight was
          // cached — re-measure once at the edge so a stale (small) cache
          // can't stop the scroll short of the real bottom.
          wallHeight = document.body.scrollHeight;
          atEnd = window.scrollY + window.innerHeight >= wallHeight - 1;
        }
        if (!paused && !lightboxOpen && !atEnd) {
          const before = window.scrollY;
          window.scrollBy(0, AUTOSCROLL * dt);
          // Clamped at the real bottom: either batches remain and the
          // loader went idle (observer only fires on zone crossings) —
          // kick it — or everything loaded and a stale-large cached
          // wallHeight keeps atEnd false — refresh it so we stop
          // cleanly. Rate-limited: doing this every pinned frame forces
          // a layout per frame and deepens the jank that pinned us.
          if (window.scrollY === before && now - lastKick > 500) {
            lastKick = now;
            wallHeight = document.body.scrollHeight;
            if (offset < total && !loading) checkZone();
          }
        }
      } catch {
        // A throw here would kill the rAF chain and autoscroll with it.
      }
      requestAnimationFrame(step);
    }
    requestAnimationFrame(step);
  }
</script>
</body>
</html>
`;
}
