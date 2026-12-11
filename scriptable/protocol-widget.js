// Protocol Up Next widget for Scriptable (iPhone). Build 2026.12.11-e.
// Shows the step you are on and the next ones, each with its done-by time and a live
// countdown, in the Aurora colours for where you are in the day. Reads GET /widget from
// your protocol-sync Worker, which already counts ticks from the Tick next step Shortcut.
//
// Setup: in Protocol, Settings > Alerts & timers > The Shortcuts > Copy widget script.
// Open Scriptable, tap +, paste, name it "Protocol". Run it once in the app to see it.
// Then long-press the Home Screen > Edit > Add Widget > Scriptable, pick the size,
// tap it while jiggling > Script: Protocol. Lock Screen: Customize > add a Scriptable widget.
//
// Widget Parameter (optional, in the widget's settings):
//   tick   tapping a small widget runs Tick next step instead of opening Protocol
// iOS decides when a widget redraws (often every 5 to 15 minutes), so the times are fixed
// and the countdowns run live on their own; a tick shows once iOS redraws it.

const CONFIG = {
  url: "",   // your sync URL, e.g. https://protocol-sync.you.workers.dev (filled in by Copy widget script)
  key: "",   // your sync key
  app: "https://frostie4life9.github.io/daily_schedule/",
  shortcut: "Tick next step",
};

const KC_URL = "protocol.sync.url", KC_KEY = "protocol.sync.key";
function cfg() {
  let url = CONFIG.url, key = CONFIG.key;
  if (!url && Keychain.contains(KC_URL)) url = Keychain.get(KC_URL);
  if (!key && Keychain.contains(KC_KEY)) key = Keychain.get(KC_KEY);
  return { url: String(url || "").trim().replace(/\/+$/, ""), key: String(key || "").trim() };
}
async function askCfg() {
  const a = new Alert();
  a.title = "Protocol sync";
  a.message = "Your sync URL and key, from Protocol's Sync tab. Kept in Scriptable's Keychain.";
  a.addTextField("https://protocol-sync….workers.dev", cfg().url);
  a.addSecureTextField("Sync key", "");
  a.addAction("Save"); a.addCancelAction("Cancel");
  if ((await a.presentAlert()) === -1) return false;
  Keychain.set(KC_URL, a.textFieldValue(0).trim()); Keychain.set(KC_KEY, a.textFieldValue(1).trim());
  return true;
}

// ---- Aurora palette (matches the app's #aurora layers) ----
const SKY = {
  morning: { c: ["#FFC27A", "#FF8F8F", "#5A2A4A", "#1A0F1E"], ink: "#2A1215", dim: "#5b3036", chip: "#ffffff55" },
  shower:  { c: ["#4FD8FF", "#4A7BFF", "#1D2E6B", "#06101F"], ink: "#F2F7FF", dim: "#bcd2f2", chip: "#ffffff33" },
  day:     { c: ["#8EF0C4", "#38C6F4", "#1E5B55", "#07150F"], ink: "#062018", dim: "#21483d", chip: "#ffffff55" },
  night:   { c: ["#8C6BFF", "#E05BD0", "#3E4BD8", "#07071A"], ink: "#F6F1FF", dim: "#d6c8f5", chip: "#ffffff33" },
  late:    { c: ["#FF8A5E", "#FF5082", "#7A1F2E", "#18090B"], ink: "#2A0805", dim: "#5a1d17", chip: "#ffffff55" },
};
function skyFor(w, now) {
  if (w && w.due && !w.proj && now > w.due + 2 * 60e3) return SKY.late;
  const au = (w && w.au) || "";
  if (SKY[au]) return SKY[au];
  const h = new Date(now).getHours();
  return h < 11 ? SKY.morning : h < 18 ? SKY.day : SKY.night;
}
function bg(widget, sky) {
  const g = new LinearGradient();
  g.colors = sky.c.map(x => new Color(x));
  g.locations = [0, 0.4, 0.78, 1];
  g.startPoint = new Point(0, 0); g.endPoint = new Point(0.8, 1);
  widget.backgroundGradient = g;
}
const col = (hex) => new Color(hex.slice(0, 7), hex.length > 7 ? parseInt(hex.slice(7), 16) / 255 : 1);

function clock(ms) {
  const d = new Date(ms); let h = d.getHours(); const m = d.getMinutes();
  const ap = h < 12 ? "a" : "p"; h = h % 12 || 12;
  return h + ":" + String(m).padStart(2, "0") + ap;
}

// ---- data ----
async function load() {
  const c = cfg();
  if (!c.url || !c.key) return { err: "Run this script in Scriptable once to add your sync URL and key." };
  const fm = FileManager.local(), cache = fm.joinPath(fm.documentsDirectory(), "protocol-widget.json");
  try {
    const r = new Request(c.url + "/widget");
    r.headers = { "x-sync-key": c.key }; r.timeoutInterval = 12;
    const j = await r.loadJSON();
    if (r.response && r.response.statusCode === 401) return { err: "Sync key was refused. Run the script to fix it." };
    if (!j || !("w" in j)) return { err: "Your Worker has no /widget yet. Deploy the latest Worker." };
    fm.writeString(cache, JSON.stringify(j));
    return j;
  } catch (e) {
    if (fm.fileExists(cache)) { const j = JSON.parse(fm.readString(cache)); j.offline = true; return j; }
    return { err: "Could not reach your sync Worker." };
  }
}
// The next steps with live due times. Steps after an overdue one move along with the clock.
function steps(w, now) {
  if (!w) return [];
  let q = Array.isArray(w.q) && w.q.length ? w.q.slice() : (w.id ? [{ id: w.id, l: w.l, num: w.num, due: w.due, proj: w.proj }].concat((w.then || []).map(l => ({ l }))) : []);
  const b = q[0] && q[0].b; let cur = null;
  q = q.map(x => Object.assign({}, x));
  q.forEach((x, i) => {
    if (x.proj || x.b !== b || x.due == null) { return; }
    if (i === 0) { cur = Math.max(x.due, now); return; }
    if (cur != null) { cur += (+x.m > 0 ? +x.m : 1) * 60e3; x.due = cur; }
  });
  return q;
}

// ---- pieces ----
function text(stack, s, size, color, opts) {
  opts = opts || {};
  const t = stack.addText(String(s));
  t.font = opts.mono ? Font.mediumMonospacedSystemFont(size) : (opts.weight === "heavy" ? Font.heavyRoundedSystemFont(size)
    : opts.weight === "bold" ? Font.boldRoundedSystemFont(size) : Font.semiboldRoundedSystemFont(size));
  t.textColor = col(color); t.lineLimit = opts.lines || 1; t.minimumScaleFactor = opts.min || 0.6;
  if (opts.opacity) t.textOpacity = opts.opacity;
  return t;
}
// "by 7:52a · 4:12" pill: the done-by time and a countdown that runs live (counts up once over)
function pill(stack, x, sky, now, size) {
  const p = stack.addStack(); p.layoutHorizontally(); p.centerAlignContent();
  p.backgroundColor = col(sky.chip); p.cornerRadius = 9; p.setPadding(3, 8, 3, 8);
  if (x.proj || x.due == null) { text(p, x.proj ? "later" : "—", size, sky.ink, { mono: true }); return p; }
  const over = now > x.due;
  text(p, (over ? "was " : "by ") + clock(x.due) + " · ", size, sky.ink, { mono: true });
  const d = p.addDate(new Date(x.due)); d.applyTimerStyle();
  d.font = Font.mediumMonospacedSystemFont(size); d.textColor = col(sky.ink); d.lineLimit = 1;
  if (over) text(p, " over", size, sky.ink, { mono: true });
  return p;
}
function bar(stack, frac, sky, width) {
  const dc = new DrawContext(); dc.size = new Size(width, 6); dc.opaque = false; dc.respectScreenScale = true;
  const r = (x, w, c) => { const pth = new Path(); pth.addRoundedRect(new Rect(x, 0, w, 6), 3, 3); dc.addPath(pth); dc.setFillColor(col(c)); dc.fillPath(); };
  r(0, width, sky.ink + "26");
  if (frac > 0) r(0, Math.max(6, width * Math.min(1, frac)), sky.ink + "cc");
  stack.addImage(dc.getImage()).imageSize = new Size(width, 6);
}
function tickBtn(stack, sky) {
  const s = stack.addStack(); s.size = new Size(30, 30); s.cornerRadius = 15; s.backgroundColor = col(sky.chip);
  s.centerAlignContent(); s.url = tickURL();
  const i = s.addImage(SFSymbol.named("checkmark").image); i.imageSize = new Size(13, 13); i.tintColor = col(sky.ink);
  return s;
}
function tickURL() { return "shortcuts://run-shortcut?name=" + encodeURIComponent(CONFIG.shortcut); }
function footer(stack, w, sky, width) {
  const left = Math.max(0, (+w.total || 0) - (+w.done || 0));
  const ph = { morning: "Morning", shower: "Shower", day: "Day", night: "Night", late: "Running late" }[w.au] || "Today";
  text(stack, ph + " · " + (left ? left + " left" : "all done"), 12, sky.dim);
  stack.addSpacer(5);
  bar(stack, w.total ? w.done / w.total : 0, sky, width);
}
function eye(stack, s, sky) { text(stack, s, 11, sky.dim, { mono: true }); }

// ---- sizes ----
function small(widget, w, q, sky, now) {
  const top = widget.addStack(); top.layoutHorizontally(); top.topAlignContent();
  eye(top, "UP NEXT" + (q[0].num ? " · " + q[0].num : ""), sky); top.addSpacer();
  widget.addSpacer(4);
  text(widget, q[0].l, 26, sky.ink, { weight: "heavy", lines: 2, min: 0.5 });
  widget.addSpacer(6);
  pill(widget, q[0], sky, now, 11);
  widget.addSpacer();
  footer(widget, w, sky, 126);
}
function medium(widget, w, q, sky, now) {
  const row = widget.addStack(); row.layoutHorizontally();
  const L = row.addStack(); L.layoutVertically(); L.size = new Size(168, 0);
  eye(L, "UP NEXT" + (q[0].num ? " · " + q[0].num : ""), sky);
  L.addSpacer(4);
  text(L, q[0].l, 28, sky.ink, { weight: "heavy", lines: 2, min: 0.5 });
  L.addSpacer(6);
  pill(L, q[0], sky, now, 11);
  row.addSpacer(10);
  const R = row.addStack(); R.layoutVertically();
  const head = R.addStack(); head.layoutHorizontally(); head.addSpacer(); tickBtn(head, sky);
  q.slice(1, 3).forEach(x => {
    R.addSpacer(3);
    const n = R.addStack(); n.layoutHorizontally(); n.bottomAlignContent();
    if (x.num) { text(n, x.num + " ", 11, sky.dim, { mono: true }); }
    text(n, x.l, 14, sky.ink, { weight: "bold" });
    R.addSpacer(2);
    const t = R.addStack(); t.layoutHorizontally();
    if (x.proj || x.due == null) text(t, "later", 10, sky.dim, { mono: true });
    else { text(t, "by " + clock(x.due) + " · ", 10, sky.dim, { mono: true });
      const d = t.addDate(new Date(x.due)); d.applyTimerStyle(); d.font = Font.mediumMonospacedSystemFont(10); d.textColor = col(sky.dim); }
  });
  widget.addSpacer();
  footer(widget, w, sky, 290);
}
function large(widget, w, q, sky, now) {
  const head = widget.addStack(); head.layoutHorizontally();
  const L = head.addStack(); L.layoutVertically();
  eye(L, "UP NEXT" + (q[0].num ? " · " + q[0].num : "") + (w.ph ? " · " + w.ph.toUpperCase() : ""), sky);
  L.addSpacer(4);
  text(L, q[0].l, 32, sky.ink, { weight: "heavy", lines: 2, min: 0.5 });
  L.addSpacer(6);
  pill(L, q[0], sky, now, 12);
  head.addSpacer(); tickBtn(head, sky);
  widget.addSpacer(14);
  q.slice(1, 7).forEach(x => {
    const r = widget.addStack(); r.layoutHorizontally(); r.centerAlignContent();
    text(r, (x.num || "  ") + " ", 12, sky.dim, { mono: true });
    text(r, x.l, 16, sky.ink, { weight: "bold" });
    r.addSpacer();
    if (x.proj || x.due == null) text(r, "later", 12, sky.dim, { mono: true });
    else { text(r, clock(x.due) + "  ", 12, sky.dim, { mono: true });
      const d = r.addDate(new Date(x.due)); d.applyTimerStyle(); d.font = Font.mediumMonospacedSystemFont(12); d.textColor = col(sky.ink); d.rightAlignText(); }
    widget.addSpacer(7);
  });
  widget.addSpacer();
  footer(widget, w, sky, 310);
}
// Lock Screen: iOS draws these in one tint, so no colour here.
function rect(widget, w, q, now) {
  const x = q[0];
  const by = x.proj || x.due == null ? "UP NEXT" : "UP NEXT · BY " + clock(x.due).toUpperCase();
  const e = widget.addText(by); e.font = Font.mediumMonospacedSystemFont(10); e.textOpacity = 0.75;
  const t = widget.addText(x.l); t.font = Font.heavyRoundedSystemFont(17); t.minimumScaleFactor = 0.6; t.lineLimit = 1;
  const s = widget.addStack(); s.layoutHorizontally();
  if (!x.proj && x.due != null) {
    const d = s.addDate(new Date(x.due)); d.applyTimerStyle(); d.font = Font.mediumMonospacedSystemFont(12);
    if (q[1]) { const n = s.addText("  then " + q[1].l); n.font = Font.mediumMonospacedSystemFont(11); n.textOpacity = 0.75; n.lineLimit = 1; }
  } else if (q[1]) { const n = s.addText("then " + q[1].l); n.font = Font.mediumMonospacedSystemFont(11); n.textOpacity = 0.75; }
}
function inline(widget, w, q) {
  const x = q[0];
  widget.addText((x.proj || x.due == null) ? "Next: " + x.l : x.l + " by " + clock(x.due));
}
function circle(widget, w, q) {
  widget.addAccessoryWidgetBackground = true;
  const t = widget.addText(String(Math.max(0, (+w.total || 0) - (+w.done || 0))));
  t.font = Font.heavyRoundedSystemFont(20); t.centerAlignText();
  const s = widget.addText("left"); s.font = Font.mediumSystemFont(10); s.centerAlignText();
}

async function build(fam) {
  const now = Date.now();
  const j = await load();
  const widget = new ListWidget();
  const lock = /^accessory/.test(fam);
  const param = String(args.widgetParameter || "").trim().toLowerCase();
  widget.url = (param === "tick" && fam === "small") ? tickURL() : CONFIG.app;
  if (j.err) {
    if (!lock) bg(widget, SKY.night);
    const t = widget.addText(j.err); t.font = Font.mediumRoundedSystemFont(lock ? 11 : 13);
    if (!lock) t.textColor = col(SKY.night.ink);
    widget.refreshAfterDate = new Date(now + 15 * 60e3);
    return widget;
  }
  const w = j.w || {}, q = steps(w, now);
  const sky = skyFor(q[0] ? Object.assign({}, w, { due: q[0].due, proj: q[0].proj }) : w, now);
  if (!lock) { bg(widget, sky); widget.setPadding(14, 14, 12, 14); }
  if (j.stale || !q.length) {
    const msg = j.stale ? "Open Protocol to start today" : "All done today";
    if (lock) { widget.addText(msg).font = Font.heavyRoundedSystemFont(fam === "accessoryCircular" ? 11 : 14); }
    else { eye(widget, j.stale ? "PROTOCOL" : "DONE", sky); widget.addSpacer(4); text(widget, msg, 22, sky.ink, { weight: "heavy", lines: 3 }); widget.addSpacer(); if (!j.stale) footer(widget, w, sky, fam === "small" ? 126 : 290); }
    widget.refreshAfterDate = new Date(now + 30 * 60e3);
    return widget;
  }
  if (fam === "accessoryRectangular") rect(widget, w, q, now);
  else if (fam === "accessoryInline") inline(widget, w, q);
  else if (fam === "accessoryCircular") circle(widget, w, q);
  else if (fam === "medium") medium(widget, w, q, sky, now);
  else if (fam === "large" || fam === "extraLarge") large(widget, w, q, sky, now);
  else small(widget, w, q, sky, now);
  if (j.offline && !lock) { widget.addSpacer(2); text(widget, "offline · last synced " + clock(j.t || now), 9, sky.dim); }
  // ask iOS to redraw when the top step falls due (to turn coral), else in a few minutes
  const due = q[0].due && !q[0].proj ? q[0].due + 2 * 60e3 : 0;
  widget.refreshAfterDate = new Date(due > now ? Math.min(due, now + 15 * 60e3) : now + 5 * 60e3);
  return widget;
}

if (config.runsInWidget) {
  Script.setWidget(await build(config.widgetFamily));
} else {
  if (!cfg().url || !cfg().key) await askCfg();
  const a = new Alert(); a.title = "Protocol widget";
  a.addAction("Preview medium"); a.addAction("Preview small"); a.addAction("Preview large");
  a.addAction("Change sync URL / key"); a.addCancelAction("Done");
  const i = await a.presentSheet();
  if (i === 0) await (await build("medium")).presentMedium();
  else if (i === 1) await (await build("small")).presentSmall();
  else if (i === 2) await (await build("large")).presentLarge();
  else if (i === 3) await askCfg();
}
Script.complete();
