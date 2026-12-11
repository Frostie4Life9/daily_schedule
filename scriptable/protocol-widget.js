// Protocol Up Next widget for Scriptable (iPhone). Build 2026.12.11-x.
// Shows the step you are on and the next ones, each with its done-by time and a live
// countdown, in the Aurora colours for where you are in the day. Reads GET /widget from
// your protocol-sync Worker, which already counts ticks from the Tick next step Shortcut.
//
// Setup: in Protocol, Settings > Alerts & timers > The Shortcuts > Copy widget script.
// Open Scriptable, tap +, paste, name it "Protocol". Run it once in the app to see it.
// Then long-press the Home Screen > Edit > Add Widget > Scriptable, pick the size,
// tap it while jiggling > Script: Protocol. Lock Screen: Customize > add a Scriptable widget.
//
// Medium size: tap any step to tick that exact step. That runs this script in Scriptable, which
// sends the tick to your sync Worker at the time you tapped (Scriptable opens for a moment).
// The glow backgrounds and icons load once from Protocol's site and are kept offline after that.
//
// Widget Parameter (optional, in the widget's settings):
//   tick   tapping a small widget runs Tick next step instead of opening Protocol
// iOS decides when a widget redraws (often every 5 to 15 minutes), so the times are fixed
// and the countdowns run live on their own; a tick shows once iOS redraws it.

const CONFIG = {
  url: "",   // your sync URL, e.g. https://protocol-sync.you.workers.dev (filled in by Copy widget script)
  key: "",   // your sync key
  app: "https://frostie4life9.github.io/daily_schedule/",
  // What a tap on the widget opens. "webapp://" opens the web app you added to the Home Screen from
  // Safari (iOS has no link for one particular web app, so with several it opens whichever iOS picks).
  // Put "" to open the site in your default browser instead.
  open: "webapp://",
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
  morning: { c: ["#FFC27A", "#FF8F8F", "#5A2A4A", "#1A0F1E"], ink: "#2A1215", dim: "#5b3036", chip: "#ffffff55", lo: "#FFFFFF", now: "#ffffff4d" },
  shower:  { c: ["#4FD8FF", "#4A7BFF", "#1D2E6B", "#06101F"], ink: "#F2F7FF", dim: "#bcd2f2", chip: "#ffffff33", lo: "#F2F7FF", now: "#0a062847" },
  day:     { c: ["#8EF0C4", "#38C6F4", "#1E5B55", "#07150F"], ink: "#062018", dim: "#21483d", chip: "#ffffff55", lo: "#EAFFF6", now: "#ffffff4d" },
  night:   { c: ["#8C6BFF", "#E05BD0", "#3E4BD8", "#07071A"], ink: "#F6F1FF", dim: "#d6c8f5", chip: "#ffffff33", lo: "#F6F1FF", now: "#0a062847" },
  late:    { c: ["#FF8A5E", "#FF5082", "#7A1F2E", "#18090B"], ink: "#2A0805", dim: "#5a1d17", chip: "#ffffff55", lo: "#FFFFFF", now: "#ffffff4d" },
};
Object.keys(SKY).forEach(k => { SKY[k].key = k; });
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
  // Once a step is past due the pill says so in plain text. A live timer would count up from
  // there, and on a widget iOS has not redrawn since you ticked the step, that looked like a
  // timer still running on a step that was already done.
  if (now > x.due) { text(p, "was " + clock(x.due) + " · late", size, sky.ink, { mono: true }); return p; }
  text(p, "by " + clock(x.due) + " · ", size, sky.ink, { mono: true });
  const d = p.addDate(new Date(x.due)); d.applyTimerStyle();
  d.font = Font.mediumMonospacedSystemFont(size); d.textColor = col(sky.ink); d.lineLimit = 1;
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
// ---- glow backgrounds and icons (2026.12.11-u): PNG/JPG files on Protocol's site, kept in
// Scriptable's cache after the first download, so the widget draws them offline too ----
const ASSET_V = "1";
async function asset(name) {
  const fm = FileManager.local(), dir = fm.joinPath(fm.cacheDirectory(), "protocol-widget-" + ASSET_V);
  try {
    if (!fm.fileExists(dir)) fm.createDirectory(dir, true);
    const p = fm.joinPath(dir, name);
    if (fm.fileExists(p)) return fm.readImage(p);
    const r = new Request(CONFIG.app.replace(/\/?$/, "/") + "widgets/ios/" + name); r.timeoutInterval = 8;
    const img = await r.loadImage();
    if (r.response && r.response.statusCode && r.response.statusCode !== 200) return null;
    fm.writeImage(p, img);
    return img;
  } catch (e) { return null; }
}
const SYM = { flame: "flame.fill", star: "star.fill", bulb: "lightbulb.fill", check: "checkmark.circle.fill" };
async function icons() {
  const o = {};
  for (const k of Object.keys(SYM)) o[k] = await asset("ic-" + k + ".png");
  return o;
}
// tapping a step: run this script with ?tick=<id> (see the bottom of the file)
function stepURL(id) {
  return "scriptable:///run/" + encodeURIComponent(Script.name()) + "?tick=" + encodeURIComponent(id);
}
function medW() {
  const w = Device.screenSize().width;
  return w >= 428 ? 364 : w >= 414 ? 360 : w >= 390 ? 338 : w >= 375 ? 329 : 321;
}
function ringImg(color) {
  const dc = new DrawContext(); dc.size = new Size(15, 15); dc.opaque = false; dc.respectScreenScale = true;
  dc.setStrokeColor(col(color)); dc.setLineWidth(1.6); dc.strokeEllipse(new Rect(0.8, 0.8, 13.4, 13.4));
  return dc.getImage();
}
// the block bar: one segment per step, done ones solid, the one you are on outlined
function segBar(stack, done, total, color, width) {
  total = Math.max(1, Math.min(40, total || 1)); done = Math.max(0, Math.min(total, done || 0));
  const gap = 3, h = 6, sw = (width - gap * (total - 1)) / total;
  const dc = new DrawContext(); dc.size = new Size(width, h); dc.opaque = false; dc.respectScreenScale = true;
  for (let i = 0; i < total; i++) {
    const x = i * (sw + gap), pth = new Path(); pth.addRoundedRect(new Rect(x, 0, sw, h), 3, 3); dc.addPath(pth);
    if (i < done) { dc.setFillColor(col(color + "e6")); dc.fillPath(); }
    else if (i === done) { dc.setStrokeColor(col(color + "e6")); dc.setLineWidth(1.4);
      const o = new Path(); o.addRoundedRect(new Rect(x + 0.7, 0.7, sw - 1.4, h - 1.4), 2.5, 2.5); dc.addPath(o); dc.strokePath(); }
    else { dc.setFillColor(col(color + "38")); dc.fillPath(); }
  }
  stack.addImage(dc.getImage()).imageSize = new Size(width, h);
}
function stat(stack, img, key, value, sky) {
  const s = stack.addStack(); s.layoutHorizontally(); s.centerAlignContent();
  const i = s.addImage(img || SFSymbol.named(SYM[key]).image);
  if (img) i.imageSize = new Size(20, 20); else { i.imageSize = new Size(12, 12); i.tintColor = col(sky.lo); }
  s.addSpacer(img ? 1 : 4);
  const t = s.addText(String(value)); t.font = Font.boldRoundedSystemFont(12); t.textColor = col(sky.lo); t.lineLimit = 1;
  stack.addSpacer(7);
}
async function medium(widget, w, q, sky, now) {
  const W = medW() - 28, x = w.x || {};
  const bgImg = await asset("bg-" + sky.key + ".jpg");
  if (bgImg) widget.backgroundImage = bgImg;
  const row = widget.addStack(); row.layoutHorizontally(); row.topAlignContent();
  // left: the step on top, big, with its done-by time and live countdown
  const L = row.addStack(); L.layoutVertically(); L.size = new Size(136, 0);
  const top = q[0];
  if (top.id) L.url = stepURL(top.id);
  const lateEye = sky.key === "late" && x.pace;
  eye(L, lateEye ? (top.num ? top.num + " · " : "") + String(x.pace).toUpperCase() : "UP NEXT" + (top.num ? " · " + top.num : ""), sky);
  L.addSpacer(3);
  text(L, top.l, 27, sky.ink, { weight: "heavy", lines: 2, min: 0.5 });
  L.addSpacer(6);
  pill(L, top, sky, now, 11);
  row.addSpacer(10);
  // right: the step on top and the three after it, each one ticks itself when tapped
  const R = row.addStack(); R.layoutVertically();
  const ring = ringImg(sky.ink);
  q.slice(0, 4).forEach((s, i) => {
    const r = R.addStack(); r.layoutHorizontally(); r.centerAlignContent();
    r.setPadding(3, 5, 3, 5); r.cornerRadius = 8;
    if (i === 0) r.backgroundColor = col(sky.now);
    if (s.id) r.url = stepURL(s.id);
    const ci = r.addImage(ring); ci.imageSize = new Size(15, 15);
    r.addSpacer(7);
    const t = r.addText(s.l); t.font = i === 0 ? Font.heavyRoundedSystemFont(13) : Font.boldRoundedSystemFont(12.5);
    t.textColor = col(sky.ink); t.lineLimit = 1; t.minimumScaleFactor = 0.75;
    r.addSpacer();
    const when = i === 0 ? (s.due != null && !s.proj && now > s.due ? "late" : "now") : (s.proj || s.due == null ? "later" : clock(s.due));
    const tt = r.addText(when); tt.font = Font.mediumMonospacedSystemFont(10.5); tt.textColor = col(i === 0 ? sky.ink : sky.dim); tt.lineLimit = 1;
    R.addSpacer(1);
  });
  widget.addSpacer();
  // bottom: block and pace, then streak, extras, school, steps done, then the block bar
  const ic = await icons();
  const f = widget.addStack(); f.layoutHorizontally(); f.centerAlignContent();
  const b = x.blk;
  const label = (b ? b.n + " " + b.d + "/" + b.t : ({ morning: "Morning", shower: "Shower", day: "Day", night: "Night", late: "Running late" }[w.au] || "Today"))
    + (x.pace ? " · " + x.pace : "");
  const lt = f.addText(label); lt.font = Font.boldRoundedSystemFont(11); lt.textColor = col(sky.lo); lt.lineLimit = 1; lt.minimumScaleFactor = 0.7;
  f.addSpacer();
  if (x.streak != null) stat(f, ic.flame, "flame", x.streak, sky);
  if (x.ex && x.ex[1]) stat(f, ic.star, "star", x.ex[0] + "/" + x.ex[1], sky);
  if (x.sc && x.sc[1]) stat(f, ic.bulb, "bulb", x.sc[0] + "/" + x.sc[1], sky);
  stat(f, ic.check, "check", (+w.done || 0) + "/" + (+w.total || 0), sky);
  widget.addSpacer(5);
  if (b && b.t) segBar(widget, b.d, b.t, sky.lo, W);
  else segBar(widget, +w.done || 0, +w.total || 1, sky.lo, W);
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
  widget.url = (param === "tick" && fam === "small") ? tickURL() : (CONFIG.open || CONFIG.app);
  if (j.err) {
    if (!lock) bg(widget, SKY.night);
    const t = widget.addText(j.err); t.font = Font.mediumRoundedSystemFont(lock ? 11 : 13);
    if (!lock) t.textColor = col(SKY.night.ink);
    widget.refreshAfterDate = new Date(now + 15 * 60e3);
    return widget;
  }
  const w = j.w || {}, tapped = {};
  // only taps newer than the copy Protocol last synced (if you untick in the app later, it shows again)
  tapsRead().forEach(x => { if (x.t > (+w.t || 0)) tapped[x.id] = 1; });
  if (Array.isArray(w.q)) w.q = w.q.filter(x => !(x && tapped[x.id]));
  if (w.id && tapped[w.id] && !(w.q && w.q.length)) { w.id = null; w.all = true; }
  const q = steps(w, now);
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
  else if (fam === "medium") await medium(widget, w, q, sky, now);
  else if (fam === "large" || fam === "extraLarge") large(widget, w, q, sky, now);
  else small(widget, w, q, sky, now);
  if (j.offline && !lock) { widget.addSpacer(2); text(widget, "offline · last synced " + clock(j.t || now), 9, sky.dim); }
  // ask iOS to redraw the moment the top step falls due (so its countdown never runs on past
  // zero), else in a few minutes; iOS still decides when, within its own budget
  const due = q[0].due && !q[0].proj ? q[0].due : 0;
  widget.refreshAfterDate = new Date(due > now ? Math.min(due, now + 15 * 60e3) : now + 5 * 60e3);
  return widget;
}

// A tap on a step in the medium widget runs this script with ?tick=<id>: send that tick to the
// Worker now, at the time you tapped, and say what happened. Undo takes it back until Protocol
// has picked it up.
async function tickStep(id) {
  const c = cfg(), a = new Alert(); a.title = "Protocol";
  let say = "";
  try {
    const r = new Request(c.url + "/tick"); r.method = "POST"; r.timeoutInterval = 12;
    r.headers = { "x-sync-key": c.key, "content-type": "application/json" };
    r.body = JSON.stringify({ id: id, any: true });
    const j = await r.loadJSON();
    say = (j && j.say) || (j && j.ok ? "Ticked." : "Nothing was ticked.");
    a.message = say;
    if (j && j.ok) { tapsAdd(id); a.addAction("Done"); a.addDestructiveAction("Undo"); a.addAction("Open Protocol"); }
    else a.addAction("OK");
  } catch (e) { a.message = "Could not reach your sync Worker, so nothing was ticked."; a.addAction("OK"); }
  const i = await a.presentAlert();
  if (i === 2) Safari.open(CONFIG.open || CONFIG.app);
  if (i === 1) {
    try {
      const u = new Request(c.url + "/tick/undo"); u.method = "POST"; u.headers = { "x-sync-key": c.key }; u.timeoutInterval = 12;
      const j = await u.loadJSON(); if (j && j.ok) tapsDrop(id); const b = new Alert(); b.title = "Protocol"; b.message = (j && j.say) || "Undone."; b.addAction("OK"); await b.presentAlert();
    } catch (e) {}
  }
}

// Steps ticked from this phone, kept for a few hours, so a redraw that still gets an older copy
// (offline, or before the Worker has it) never shows a step you already ticked.
const TAPS_FILE = "protocol-widget-taps.json";
function tapsRead() {
  const fm = FileManager.local(), p = fm.joinPath(fm.documentsDirectory(), TAPS_FILE);
  try { return fm.fileExists(p) ? JSON.parse(fm.readString(p)).filter(x => x && Date.now() - x.t < 6 * 36e5) : []; } catch (e) { return []; }
}
function tapsAdd(id) {
  const fm = FileManager.local(), p = fm.joinPath(fm.documentsDirectory(), TAPS_FILE);
  try { const a = tapsRead().filter(x => x.id !== id); a.push({ id: id, t: Date.now() }); fm.writeString(p, JSON.stringify(a.slice(-30))); } catch (e) {}
}
function tapsDrop(id) {
  const fm = FileManager.local(), p = fm.joinPath(fm.documentsDirectory(), TAPS_FILE);
  try { fm.writeString(p, JSON.stringify(tapsRead().filter(x => x.id !== id))); } catch (e) {}
}

const TAP = (args.queryParameters || {}).tick;
if (config.runsInWidget) {
  Script.setWidget(await build(config.widgetFamily));
} else if (TAP) {
  if (!cfg().url || !cfg().key) await askCfg();
  await tickStep(TAP);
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
