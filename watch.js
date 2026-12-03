// Talking to the S8 Ultra watch over Web Bluetooth, and building its watch-face files.
// Protocol read from the ProFit Band app (com.profit.band).

const uuid16 = (s) => `0000${s}-0000-1000-8000-00805f9b34fb`;
const ADV = uuid16("ae00");       // the only service in the watch's advertisement
const SVC = uuid16("cc00");
const CLOCK = uuid16("cc03");      // read: [?, yy, mm, dd, hh, mi, ss, ...]
const REPLY = uuid16("cc04");      // notify: replies to commands
const CMD = uuid16("cc06");        // write: commands
const OTA_SVC = "00010203-0405-0607-0809-0a0b0c0d1912";
const OTA_DATA = "00010203-0405-0607-0809-0a0b0c0d2b12"; // face upload, write without response

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Watch {
  constructor(onState) {
    this.onState = onState;   // (state: "off" | "connecting" | "on") => void
    this.device = null;
    this.replies = [];
    this.waiter = null;
  }

  get connected() { return !!this.device?.gatt?.connected; }

  async pick() {
    // The watch advertises only service ae00, and its built-in device name is empty
    // (iOS matches names against that), so match on ae00 first.
    this.device = await navigator.bluetooth.requestDevice({
      filters: [{ services: [ADV] }, { services: [SVC] }, { namePrefix: "S8" }],
      optionalServices: [SVC, OTA_SVC, ADV],
    });
    this.device.addEventListener("gattserverdisconnected", () => this.onState("off"));
    await this.connect();
  }

  async connect() {
    this.onState("connecting");
    let lastError;
    for (let i = 0; i < 3; i++) {
      try {
        const server = await this.device.gatt.connect();
        const svc = await server.getPrimaryService(SVC);
        this.cmd = await svc.getCharacteristic(CMD);
        this.clock = await svc.getCharacteristic(CLOCK);
        const reply = await svc.getCharacteristic(REPLY);
        reply.addEventListener("characteristicvaluechanged", (e) => this.#reply(e.target.value));
        await reply.startNotifications();
        this.data = await (await server.getPrimaryService(OTA_SVC)).getCharacteristic(OTA_DATA);
        this.onState("on");
        return;
      } catch (e) {
        lastError = e;
        await sleep(800);
      }
    }
    this.onState("off");
    throw lastError;
  }

  async ensure() {
    if (!this.device) throw new Error("اول ساعت را وصل کن");
    if (!this.connected) await this.connect();
  }

  #reply(view) {
    const bytes = new Uint8Array(view.buffer.slice(view.byteOffset, view.byteOffset + view.byteLength));
    if (this.waiter && bytes[0] === this.waiter.first) {
      const w = this.waiter; this.waiter = null; w.resolve(bytes);
    } else {
      this.replies.push(bytes);
    }
  }

  #waitFor(first, ms) {
    const i = this.replies.findIndex((b) => b[0] === first);
    if (i >= 0) return Promise.resolve(this.replies.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.waiter = null; reject(new Error("ساعت جواب نداد")); }, ms);
      this.waiter = { first, resolve: (b) => { clearTimeout(t); resolve(b); } };
    });
  }

  async readClock() {
    await this.ensure();
    const v = await this.clock.readValue();
    const b = (i) => v.getUint8(i);
    return new Date(2000 + b(1), b(2) - 1, b(3), b(4), b(5), b(6));
  }

  // The watch drops the connection right after this command; that is expected.
  async setTime(now = new Date()) {
    await this.ensure();
    const bytes = [4, 0, now.getFullYear() % 100, now.getMonth() + 1, now.getDate(),
      now.getHours(), now.getMinutes(), now.getSeconds()];
    try { await this.cmd.writeValueWithResponse(new Uint8Array(bytes)); }
    catch (e) { if (this.connected) throw e; }
    await sleep(1500);
  }

  async #sendData(bytes) {
    const v = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (this.data.writeValueWithoutResponse) await this.data.writeValueWithoutResponse(v);
    else await this.data.writeValue(v);
  }

  // Upload a watch-face file. onProgress(0..1).
  async sendFace(blob, onProgress = () => {}) {
    await this.ensure();
    this.replies = [];
    for (const c of [[0xF0, 0x10, 0x20], [0xF1], [0xF2, 0x96], [0xF3]]) {
      await this.#sendData(c); await sleep(400);
    }
    let chunk = 128;
    const mtu = this.replies.find((b) => b[0] === 0xF3);
    if (mtu && mtu[1] < 128) chunk = 20;

    const n = blob.length;
    let sum = 0; for (let i = 0; i < n; i++) sum += blob[i];
    const be32 = (x) => [(x >>> 24) & 255, (x >>> 16) & 255, (x >>> 8) & 255, x & 255];
    this.replies = [];
    await this.#sendData([0xF6, 3, 240, 280 & 255, 0, 0, 16, ...be32(n), (sum >> 8) & 255, sum & 255,
      ...be32(0x40000000), 0]);

    for (;;) {
      const r = await this.#waitFor(0xF6, 15000);
      if (r[1] === 0) throw new Error("ساعت این صفحه را قبول نکرد");
      const offset = ((r[2] << 24) | (r[3] << 16) | (r[4] << 8) | r[5]) >>> 0;
      const windowSize = (r[6] << 8) | r[7];
      if (windowSize === 0 || offset >= n) break;
      const end = Math.min(offset + windowSize, n);
      for (let p = offset; p < end; p += chunk) await this.#sendData(blob.subarray(p, Math.min(p + chunk, end)));
      onProgress(end / n);
      if (end >= n) break;
    }
    await this.#sendData([0xF7]);
    onProgress(1);
  }
}

// ---------- Watch-face file ----------

// One image: the long header (this watch's 280 px height needs it), then big-endian RGB565 pixels.
function rgb565(ctx, w, h) {
  const px = ctx.getImageData(0, 0, w, h).data;
  const out = new Uint8Array(10 + w * h * 2);
  out.set([w >> 8, w & 255, h >> 8, h & 255, 16, 0, 0, 0, 0, 0]);
  for (let i = 0, o = 10; i < w * h; i++, o += 2) {
    const r = px[i * 4], g = px[i * 4 + 1], b = px[i * 4 + 2];
    const s = ((r & 0xF8) << 8) | ((g & 0xFC) << 3) | (b >> 3);
    out[o] = s >> 8; out[o + 1] = s & 255;
  }
  return out;
}

const canvas = (w, h) => {
  const c = document.createElement("canvas"); c.width = w; c.height = h;
  return [c, c.getContext("2d", { willReadFrequently: true })];
};

const imageCache = new Map();
export function loadImage(url) {
  if (!imageCache.has(url)) {
    imageCache.set(url, new Promise((resolve, reject) => {
      const im = new Image(); im.onload = () => resolve(im); im.onerror = () => reject(new Error(url)); im.src = url;
    }));
  }
  return imageCache.get(url);
}

// Round every pixel to RGB565 and back, as the app's Bitmap.Config.RGB_565 does.
function quantise(ctx, w, h) {
  const d = ctx.getImageData(0, 0, w, h);
  const p = d.data;
  for (let i = 0; i < p.length; i += 4) {
    p[i] = (p[i] & 0xF8) | (p[i] >> 5);
    p[i + 1] = (p[i + 1] & 0xFC) | (p[i + 1] >> 6);
    p[i + 2] = (p[i + 2] & 0xF8) | (p[i + 2] >> 5);
    p[i + 3] = 255;
  }
  ctx.putImageData(d, 0, 0);
}

// Build a face from a 240x280 background canvas and one of the manifest's views.
export async function buildFace(bgCanvas, items) {
  const W = bgCanvas.width, H = bgCanvas.height;
  const [bg, bctx] = canvas(W, H);
  bctx.drawImage(bgCanvas, 0, 0);
  quantise(bctx, W, H);

  const chunks = [new Uint8Array(32)];
  let size = 32;
  const imgOffsets = [];
  const firstImg = [];
  const push = (bytes) => { imgOffsets.push(size); chunks.push(bytes); size += bytes.length; };

  firstImg[0] = 0;
  push(rgb565(bctx, W, H));
  for (let k = 1; k < items.length; k++) {
    const it = items[k];
    const step = Math.floor(it.w / it.show);
    firstImg[k] = imgOffsets.length;
    const glyphs = await Promise.all(it.files.map(loadImage));
    for (let col = 0; col < it.show; col++) {
      for (const g of glyphs) {
        const [, t] = canvas(g.naturalWidth, g.naturalHeight);
        t.drawImage(bg, -(col * step + it.x), -it.y);
        t.drawImage(g, 0, 0);
        push(rgb565(t, g.naturalWidth, g.naturalHeight));
      }
    }
  }
  const imagesEnd = size;

  const table = new Uint8Array(imgOffsets.length * 4);
  const tableAddr = imgOffsets.map((off, i) => {
    new DataView(table.buffer).setUint32(i * 4, off);
    return imagesEnd + i * 4;
  });
  chunks.push(table); size += table.length;
  const tableEnd = size;

  const per = 20;
  const desc = new Uint8Array(4 + per * items.length);
  const dv = new DataView(desc.buffer);
  desc[0] = 0x80; desc[1] = items.length;
  items.forEach((it, k) => {
    const o = 4 + k * per;
    desc[o] = it.type;
    dv.setUint16(o + 1, it.x); dv.setUint16(o + 3, it.y); dv.setUint16(o + 5, it.w); dv.setUint16(o + 7, it.h);
    dv.setUint32(o + 9, tableAddr[firstImg[k]]);
    desc[o + 15] = it.dir ? it.files.length : 1;
    desc[o + 16] = Math.floor(it.w / it.show) & 255;
    const para = it.type === 4 ? 8 : it.para;
    desc[o + 17] = para & 255; desc[o + 18] = (para >> 8) & 255; desc[o + 19] = (para >> 16) & 255;
  });
  const viewOffsets = [size];
  chunks.push(desc); size += desc.length;
  for (let i = 0; i < 3; i++) { viewOffsets.push(size); chunks.push(new Uint8Array(4)); size += 4; }
  const viewsEnd = size;

  const tail = new Uint8Array(4 + 4 * viewOffsets.length);
  const tv = new DataView(tail.buffer);
  tv.setUint32(0, viewOffsets.length, true);
  viewOffsets.forEach((v, i) => tv.setUint32(4 + i * 4, v));
  chunks.push(tail); size += tail.length;

  const out = new Uint8Array(size);
  let p = 0; for (const c of chunks) { out.set(c, p); p += c.length; }
  const hv = new DataView(out.buffer);
  out[3] = 32;
  hv.setUint32(4, imagesEnd); hv.setUint32(8, tableEnd); hv.setUint32(12, viewsEnd);
  out.set([0x55, 0xEE, 0xDD, 0xAA], 20);
  return out;
}

// What the watch will show: glyphs over the background for a given time (weekday 0 = Monday).
export async function drawPreview(ctx, bgCanvas, items, now = new Date()) {
  ctx.drawImage(bgCanvas, 0, 0);
  const hh = now.getHours(), mm = now.getMinutes(), day = now.getDate(), wd = (now.getDay() + 6) % 7;
  const values = { 14: [Math.floor(hh / 10)], 15: [hh % 10], 16: [Math.floor(mm / 10)], 17: [mm % 10],
    7: [wd], 3: [Math.floor(day / 10), day % 10] };
  for (const it of items.slice(1)) {
    const step = Math.floor(it.w / it.show);
    const vals = values[it.type] ?? [0];
    for (let col = 0; col < vals.length; col++) {
      const g = await loadImage(it.files[Math.min(vals[col], it.files.length - 1)]);
      ctx.drawImage(g, it.x + col * step, it.y);
    }
  }
}
