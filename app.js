
// Browser-standard shim for Android Tablet / Opera (no chrome.* extension APIs needed)
const _spLocalStore = {
  get: async (key) => {
    try {
      const raw = localStorage.getItem("sp_" + key);
      return { [key]: raw ? JSON.parse(raw) : undefined };
    } catch { return {}; }
  },
  set: async (obj) => {
    for (const [k, v] of Object.entries(obj)) {
      localStorage.setItem("sp_" + k, JSON.stringify(v));
    }
  }
};
if (typeof window.chrome === "undefined") window.chrome = {};
if (!window.chrome.storage) window.chrome.storage = { local: _spLocalStore };
if (!window.chrome.runtime) window.chrome.runtime = { onMessage: { addListener: () => {} } };

if ("serviceWorker" in navigator && location.protocol.startsWith("http")) {
  navigator.serviceWorker.register("./sw.js").catch(() => {});
}

// === zip.js ===
// StylePilot AI — Pure-JS Local ZIP Unpacker (zero external dependencies)
// Supports Store (method 0) and Deflate (method 8 via DecompressionStream('deflate-raw')).
async function extractImagesFromZip(file) {
  const buf = await file.arrayBuffer();
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  const minOffset = Math.max(0, bytes.length - 65557);
  for (let i = bytes.length - 22; i >= minOffset; i--) {
    if (view.getUint32(i, true) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive (EOCD not found).");
  }

  const totalEntries = view.getUint16(eocdOffset + 10, true);
  const cdOffset = view.getUint32(eocdOffset + 16, true);
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const imageFiles = [];

  let pos = cdOffset;
  for (let idx = 0; idx < totalEntries; idx++) {
    if (pos + 46 > bytes.length || view.getUint32(pos, true) !== 0x02014b50) break;

    const method = view.getUint16(pos + 10, true);
    const compSize = view.getUint32(pos + 20, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localHeaderOffset = view.getUint32(pos + 42, true);

    const name = decoder.decode(bytes.subarray(pos + 46, pos + 46 + nameLen));
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/") || name.includes("__MACOSX/")) continue;
    const ext = name.split(".").pop().toLowerCase();
    if (!["png", "jpg", "jpeg", "webp"].includes(ext)) continue;

    // Read local file header to find exact data offset
    if (localHeaderOffset + 30 > bytes.length || view.getUint32(localHeaderOffset, true) !== 0x04034b50) {
      continue;
    }
    const lNameLen = view.getUint16(localHeaderOffset + 26, true);
    const lExtraLen = view.getUint16(localHeaderOffset + 28, true);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const compData = bytes.subarray(dataStart, dataStart + compSize);

    let rawData = null;
    if (method === 0) {
      rawData = compData;
    } else if (method === 8 && typeof DecompressionStream !== "undefined") {
      rawData = await inflateRaw(compData);
    }

    if (rawData) {
      const mime = ext === "png" ? "image/png" : ext === "webp" ? "image/webp" : "image/jpeg";
      const baseName = name.split("/").pop();
      imageFiles.push(new File([rawData], baseName, { type: mime }));
    }
  }

  return imageFiles;
}

async function inflateRaw(bytes) {
  try {
    const ds = new DecompressionStream("deflate-raw");
    const writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const out = await new Response(ds.readable).arrayBuffer();
    return new Uint8Array(out);
  } catch {
    return null;
  }
}


// === metadata.js ===
// StylePilot AI — Local Metadata Inspector, Official Parameter Linter & Color Swatch Extractor
const OFFICIAL_MIDJOURNEY_PARAMS = new Set([
  "aspect", "ar", "chaos", "c", "oref", "no", "profile", "p", "quality", "q",
  "repeat", "r", "seed", "stealth", "raw", "stylize", "s", "sref", "tile",
  "version", "v", "draft", "weird", "w", "fast", "iw", "relax", "turbo",
  "niji", "public", "motion", "loop", "end", "bs", "sw", "sv", "video",
  "hd", "sd", "edit"
]);
async function inspectImageFile(file) {
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const rawChunks = [];

  if (isPng(bytes)) {
    const chunks = await parsePngTextChunks(bytes);
    rawChunks.push(...chunks);
  } else {
    const ascii = extractPrintableStrings(bytes, 16);
    for (const s of ascii) {
      if (s.includes("--") || s.toLowerCase().includes("midjourney") || s.toLowerCase().includes("job id")) {
        rawChunks.push({ keyword: "EmbeddedText", text: s });
      }
    }
  }

  const parsed = extractMidjourneyFields(rawChunks);

  return {
    fileName: file.name,
    mimeType: file.type || "application/octet-stream",
    size: file.size,
    rawChunks,
    extracted: parsed,
    provenance: {
      prompt: parsed.prompt ? "embedded" : "unknown",
      modelVersion: parsed.modelVersion ? "embedded" : "unknown",
      srefCodes: parsed.srefCodes.length ? "embedded" : "unknown",
      pCodes: parsed.pCodes.length ? "embedded" : "unknown",
      jobId: parsed.jobId ? "embedded" : "unknown"
    }
  };
}

function isPng(bytes) {
  return bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47;
}

async function parsePngTextChunks(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const results = [];
  let offset = 8;
  const decoder = new TextDecoder("utf-8", { fatal: false });
  const latin1 = new TextDecoder("latin1");

  while (offset + 8 <= bytes.length) {
    const length = view.getUint32(offset, false);
    const type = latin1.decode(bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd > bytes.length) break;

    const data = bytes.subarray(dataStart, dataEnd);
    if (type === "tEXt") {
      const nul = data.indexOf(0);
      if (nul !== -1) {
        results.push({
          keyword: latin1.decode(data.subarray(0, nul)),
          text: latin1.decode(data.subarray(nul + 1))
        });
      }
    } else if (type === "zTXt") {
      const nul = data.indexOf(0);
      if (nul !== -1 && nul + 2 <= data.length) {
        const text = await inflateBytes(data.subarray(nul + 2), decoder);
        if (text) results.push({ keyword: latin1.decode(data.subarray(0, nul)), text });
      }
    } else if (type === "iTXt") {
      const nul1 = data.indexOf(0);
      if (nul1 !== -1 && nul1 + 3 < data.length) {
        const compressionFlag = data[nul1 + 1];
        const nul2 = data.indexOf(0, nul1 + 3);
        if (nul2 !== -1) {
          const nul3 = data.indexOf(0, nul2 + 1);
          if (nul3 !== -1) {
            const payload = data.subarray(nul3 + 1);
            const text = compressionFlag === 1 ? await inflateBytes(payload, decoder) : decoder.decode(payload);
            if (text) results.push({ keyword: latin1.decode(data.subarray(0, nul1)), text });
          }
        }
      }
    }

    offset = dataEnd + 4;
    if (type === "IEND") break;
  }
  return results;
}

async function inflateBytes(bytes, decoder) {
  if (typeof DecompressionStream === "undefined") return "";
  try {
    const ds = new DecompressionStream("deflate");
    const writer = ds.writable.getWriter();
    writer.write(bytes);
    writer.close();
    const out = await new Response(ds.readable).arrayBuffer();
    return decoder.decode(out);
  } catch {
    return "";
  }
}

function extractPrintableStrings(bytes, minLen = 16) {
  const out = [];
  let current = [];
  for (let i = 0; i < Math.min(bytes.length, 262144); i++) {
    const b = bytes[i];
    if (b >= 32 && b <= 126) current.push(b);
    else {
      if (current.length >= minLen) out.push(String.fromCharCode(...current));
      current = [];
    }
  }
  if (current.length >= minLen) out.push(String.fromCharCode(...current));
  return out;
}

function extractMidjourneyFields(chunks) {
  let prompt = "";
  let jobId = "";
  for (const c of chunks) {
    const k = c.keyword.toLowerCase();
    if (["description", "parameters", "prompt", "comment"].includes(k) && !prompt && c.text) {
      prompt = c.text.trim();
    }
    const jobMatch = c.text.match(/Job ID:\s*([a-f0-9-]{8,})/i);
    if (jobMatch) jobId = jobMatch[1];
  }

  const cleanPrompt = prompt.replace(/\s*Job ID:\s*[a-f0-9-]{8,}.*$/i, "").trim();
  return { prompt: cleanPrompt, jobId, ...parseMidjourneyPrompt(cleanPrompt) };
}
function parseMidjourneyPrompt(text) {
  if (!text) {
    return {
      cleanSubject: "", srefCodes: [], pCodes: [], modelVersion: "", ar: "",
      stylize: "", sw: "", sv: "", chaos: "", weird: "", seed: "", iw: "",
      noTerms: "", raw: false, draft: false, tile: false, rawParams: ""
    };
  }

  const normalized = text.replace(/—/g, "--").trim();
  const firstFlagIdx = normalized.search(/\s--[a-zA-Z]+/);
  const cleanSubject = firstFlagIdx === -1 ? normalized : normalized.slice(0, firstFlagIdx).trim();
  const rawParams = firstFlagIdx === -1 ? "" : normalized.slice(firstFlagIdx).trim();

  const grab = (re) => {
    const m = normalized.match(re);
    return m ? m[1].trim() : "";
  };

  const srefRaw = grab(/--sref\s+([^\n]+?)(?=\s+--|$)/i);
  const pRaw = grab(/--(?:p|profile)\s+([^\n]+?)(?=\s+--|$)/i);

  return {
    cleanSubject,
    srefCodes: srefRaw ? srefRaw.split(/\s+/) : [],
    pCodes: pRaw ? pRaw.split(/\s+/) : [],
    modelVersion: grab(/--(?:v|version)\s+([0-9.]+)/i),
    ar: grab(/--(?:ar|aspect)\s+([0-9]+:[0-9]+)/i),
    stylize: grab(/--(?:s|stylize)\s+([0-9]+)/i),
    sw: grab(/--sw\s+([0-9]+)/i),
    sv: grab(/--sv\s+([0-9]+)/i),
    chaos: grab(/--(?:c|chaos)\s+([0-9]+)/i),
    weird: grab(/--(?:w|weird)\s+([0-9]+)/i),
    seed: grab(/--seed\s+([0-9]+)/i),
    iw: grab(/--iw\s+([0-9.]+)/i),
    noTerms: grab(/--no\s+([^\n]+?)(?=\s+--|$)/i),
    raw: /(?:^|\s)--raw(?=\s|$)/i.test(normalized),
    draft: /(?:^|\s)--draft(?=\s|$)/i.test(normalized),
    tile: /(?:^|\s)--tile(?=\s|$)/i.test(normalized),
    rawParams
  };
}
function validatePromptSyntax(promptText) {
  const warnings = [];
  const text = (promptText || "").trim();
  if (!text) return { valid: false, warnings: ["Prompt is empty."] };

  if (text.includes("—")) {
    warnings.push("Contains em-dash (—) instead of '--'.");
  }
  if (/[^\s]--[a-zA-Z]/.test(text)) {
    warnings.push("Missing space before '--' parameter.");
  }
  if (/--\w+(?:\s+[^\s--]+)?[.,;](?=\s|$)/.test(text)) {
    warnings.push("Remove trailing punctuation (comma/period) from parameters.");
  }
  if (/--style\s+raw/i.test(text)) {
    warnings.push("Use '--raw' instead of legacy '--style raw'.");
  }

  const flagMatches = [...text.matchAll(/(?:^|\s)--([a-zA-Z]+)/g)].map((m) => m[1].toLowerCase());
  const counts = {};
  for (const f of flagMatches) {
    counts[f] = (counts[f] || 0) + 1;
    if (!OFFICIAL_MIDJOURNEY_PARAMS.has(f)) {
      warnings.push(`Unrecognized parameter '--${f}'.`);
    }
  }
  for (const [flag, count] of Object.entries(counts)) {
    if (count > 1) warnings.push(`Duplicate '--${flag}' (${count}x).`);
  }

  const ar = text.match(/--(?:ar|aspect)\s+(\S+)/i);
  if (ar && !/^\d+:\d+$/.test(ar[1])) {
    warnings.push(`Invalid aspect ratio '--ar ${ar[1]}'.`);
  }

  const checkRange = (re, name, min, max) => {
    const m = text.match(re);
    if (m && (isNaN(Number(m[1])) || Number(m[1]) < min || Number(m[1]) > max)) {
      warnings.push(`'--${name} ${m[1]}' should be ${min}–${max}.`);
    }
  };
  checkRange(/--sw\s+(\S+)/i, "sw", 0, 1000);
  checkRange(/--(?:s|stylize)\s+(\S+)/i, "s", 0, 1000);
  checkRange(/--(?:c|chaos)\s+(\S+)/i, "c", 0, 100);
  checkRange(/--(?:w|weird)\s+(\S+)/i, "w", 0, 3000);

  return { valid: warnings.length === 0, warnings };
}

// Local 5-Color Swatch Extractor + Color Family Classifier via Canvas
function extractDominantPalette(dataUrl, count = 5) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const size = 48;
      const canvas = document.createElement("canvas");
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(img, 0, 0, size, size);
      const data = ctx.getImageData(0, 0, size, size).data;

      const buckets = new Map();
      for (let i = 0; i < data.length; i += 4) {
        const a = data[i + 3];
        if (a < 128) continue;
        // Quantize to 24-step RGB buckets
        const r = Math.round(data[i] / 24) * 24;
        const g = Math.round(data[i + 1] / 24) * 24;
        const b = Math.round(data[i + 2] / 24) * 24;
        // Skip near-pure-white clipart background dominance when counting accents
        if (r > 240 && g > 240 && b > 240) continue;
        const key = `${Math.min(255, r)},${Math.min(255, g)},${Math.min(255, b)}`;
        buckets.set(key, (buckets.get(key) || 0) + 1);
      }

      const sorted = [...buckets.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, count)
        .map(([rgb]) => {
          const [r, g, b] = rgb.split(",").map(Number);
          return "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
        });

      const colorFamily = classifyColorFamily(sorted[0] || "#888888");
      resolve({ palette: sorted, colorFamily });
    };
    img.onerror = () => resolve({ palette: [], colorFamily: "Neutral" });
    img.src = dataUrl;
  });
}

function classifyColorFamily(hex) {
  const r = parseInt(hex.slice(1, 3), 16) / 255;
  const g = parseInt(hex.slice(3, 5), 16) / 255;
  const b = parseInt(hex.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (d < 0.12) return l < 0.3 ? "Dark/Moody" : l > 0.72 ? "Pastel/Light" : "Neutral";
  if (l < 0.25) return "Dark/Moody";
  if (l > 0.72) return "Pastel/Light";
  let h = 0;
  if (max === r) h = ((g - b) / d) % 6;
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  h = Math.round(h * 60);
  if (h < 0) h += 360;
  return h < 70 || h >= 300 ? "Warm" : "Cool";
}


// === db.js ===
// StylePilot AI — Local-First IndexedDB Repository (v2) & Sync Layer

const DB_NAME = "StylePilotDB";
const DB_VERSION = 2;
const syncChannel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("stylepilot-sync") : null;
function notifySync(topic = "all") {
  if (syncChannel) syncChannel.postMessage({ topic, ts: Date.now() });
}
function onSync(callback) {
  if (!syncChannel) return () => {};
  const handler = (ev) => callback(ev.data);
  syncChannel.addEventListener("message", handler);
  return () => syncChannel.removeEventListener("message", handler);
}

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (ev) => {
      const db = ev.target.result;
      if (!db.objectStoreNames.contains("assets")) {
        const s = db.createObjectStore("assets", { keyPath: "id" });
        s.createIndex("assetType", "assetType", { unique: false });
      }
      if (!db.objectStoreNames.contains("blobs")) {
        const b = db.createObjectStore("blobs", { keyPath: "id" });
        b.createIndex("hash", "hash", { unique: true });
      }
      if (!db.objectStoreNames.contains("profiles")) {
        db.createObjectStore("profiles", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("vaultSets")) {
        db.createObjectStore("vaultSets", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("queueState")) {
        db.createObjectStore("queueState", { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains("results")) {
        db.createObjectStore("results", { keyPath: "id" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// --- Blobs & Deduplication ---
async function saveImageFileAsBlob(file) {
  const buffer = await file.arrayBuffer();
  const hashBuf = await crypto.subtle.digest("SHA-256", buffer);
  const hash = [...new Uint8Array(hashBuf)].map((b) => b.toString(16).padStart(2, "0")).join("");

  const db = await openDB();
  const existing = await new Promise((resolve, reject) => {
    const tx = db.transaction("blobs", "readonly");
    const req = tx.objectStore("blobs").index("hash").get(hash);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });

  if (existing) {
    return { blobId: existing.id, deduplicated: true, dataUrl: existing.dataUrl, thumbUrl: existing.thumbUrl };
  }

  const dataUrl = await fileToDataUrl(file);
  const thumbUrl = await createThumbnail(dataUrl, 440);
  const blobRecord = {
    id: crypto.randomUUID(),
    hash,
    mimeType: file.type || "image/png",
    size: file.size,
    dataUrl,
    thumbUrl,
    createdAt: Date.now()
  };

  await new Promise((resolve, reject) => {
    const tx = db.transaction("blobs", "readwrite");
    tx.objectStore("blobs").put(blobRecord);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  return { blobId: blobRecord.id, deduplicated: false, dataUrl, thumbUrl };
}
async function getAllBlobsMap() {
  const db = await openDB();
  const all = await reqPromise(db.transaction("blobs", "readonly").objectStore("blobs").getAll());
  return new Map(all.map((b) => [b.id, b]));
}

function fileToDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function createThumbnail(dataUrl, maxWidth = 440) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, maxWidth / img.width);
      const w = Math.max(1, Math.round(img.width * scale));
      const h = Math.max(1, Math.round(img.height * scale));
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      canvas.getContext("2d").drawImage(img, 0, 0, w, h);
      resolve(canvas.toDataURL("image/webp", 0.82));
    };
    img.onerror = () => resolve(dataUrl);
    img.src = dataUrl;
  });
}

// --- Assets ---
async function listAssets() {
  const db = await openDB();
  const list = await reqPromise(db.transaction("assets", "readonly").objectStore("assets").getAll());
  return list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}
async function saveAsset(asset) {
  const now = Date.now();
  const blobIds = Array.isArray(asset.blobIds)
    ? asset.blobIds.filter(Boolean).slice(0, 4)
    : asset.blobId
      ? [asset.blobId]
      : [];
  const record = {
    id: asset.id || crypto.randomUUID(),
    assetType: asset.assetType || "organize_like",
    title: (asset.title || "Untitled").trim(),
    blobId: blobIds[0] || "",
    blobIds,
    palette: Array.isArray(asset.palette) ? asset.palette : [],
    colorFamily: asset.colorFamily || "Neutral",
    categories: Array.isArray(asset.categories) ? asset.categories : [],
    sourceUrl: (asset.sourceUrl || "").trim(),
    creator: (asset.creator || "").trim(),
    prompt: (asset.prompt || "").trim(),
    pCode: (asset.pCode || "").trim(),
    srefCode: (asset.srefCode || "").trim(),
    sv: (asset.sv || "").trim(),
    modelVersion: (asset.modelVersion || "").trim(),
    tags: Array.isArray(asset.tags) ? asset.tags : [],
    rating: Number(asset.rating || 3),
    notes: (asset.notes || "").trim(),
    provenance: asset.provenance || {},
    createdAt: asset.createdAt || now,
    updatedAt: now
  };
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction("assets", "readwrite");
    tx.objectStore("assets").put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  notifySync("assets");
  return record;
}
async function deleteAsset(id) {
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction("assets", "readwrite");
    tx.objectStore("assets").delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  await reclaimOrphanBlobs();
  notifySync("assets");
}

// --- Saved Style Profiles ---
async function listProfiles() {
  const db = await openDB();
  const list = await reqPromise(db.transaction("profiles", "readonly").objectStore("profiles").getAll());
  return list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}
async function saveProfile(profile) {
  const now = Date.now();
  const record = {
    id: profile.id || crypto.randomUUID(),
    name: (profile.name || "Untitled Profile").trim(),
    categories: Array.isArray(profile.categories) ? profile.categories : [],
    lighting: (profile.lighting || "").trim(),
    paletteText: (profile.paletteText || "").trim(),
    mood: (profile.mood || "").trim(),
    medium: (profile.medium || "").trim(),
    composition: (profile.composition || "").trim(),
    pCode: (profile.pCode || "").trim(),
    srefCode: (profile.srefCode || "").trim(),
    sv: (profile.sv || "").trim(),
    sw: (profile.sw || "").trim(),
    modelVersion: (profile.modelVersion || "6.1").trim(),
    ar: (profile.ar || "").trim(),
    raw: Boolean(profile.raw),
    draft: Boolean(profile.draft),
    seed: (profile.seed || "").trim(),
    noTerms: (profile.noTerms || "").trim(),
    referenceIds: Array.isArray(profile.referenceIds) ? profile.referenceIds : [],
    notes: (profile.notes || "").trim(),
    createdAt: profile.createdAt || now,
    updatedAt: now
  };
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction("profiles", "readwrite");
    tx.objectStore("profiles").put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  notifySync("profiles");
  return record;
}
async function deleteProfile(id) {
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction("profiles", "readwrite");
    tx.objectStore("profiles").delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  notifySync("profiles");
}

// --- Vault Sets ---
async function listVaultSets() {
  const db = await openDB();
  const list = await reqPromise(db.transaction("vaultSets", "readonly").objectStore("vaultSets").getAll());
  return list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
}
async function saveVaultSet(setObj) {
  const now = Date.now();
  const record = {
    id: setObj.id || crypto.randomUUID(),
    name: (setObj.name || "Untitled Set").trim(),
    categories: Array.isArray(setObj.categories) ? setObj.categories : [],
    favorite: Boolean(setObj.favorite),
    profileId: setObj.profileId || "",
    mixerConfig: setObj.mixerConfig || null,
    prompts: Array.isArray(setObj.prompts) ? setObj.prompts : [],
    createdAt: setObj.createdAt || now,
    updatedAt: now
  };
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction("vaultSets", "readwrite");
    tx.objectStore("vaultSets").put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  notifySync("vault");
  return record;
}
async function deleteVaultSet(id) {
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction("vaultSets", "readwrite");
    tx.objectStore("vaultSets").delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  notifySync("vault");
}

// --- Testing Queue ---
async function getQueueState() {
  const db = await openDB();
  const q = await reqPromise(db.transaction("queueState", "readonly").objectStore("queueState").get("active"));
  return (
    q || {
      id: "active",
      setIds: [],
      setNames: [],
      items: [],
      cursor: 0,
      status: "idle",
      autoLoadNext: false,
      updatedAt: Date.now()
    }
  );
}
async function saveQueueState(queueState) {
  const record = { ...queueState, id: "active", updatedAt: Date.now() };
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction("queueState", "readwrite");
    tx.objectStore("queueState").put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  notifySync("queue");
  return record;
}
async function enqueueVaultSets(sets, append = false) {
  const current = await getQueueState();
  const newItems = [];
  const setNames = [];
  const setIds = [];

  for (const s of sets) {
    setNames.push(s.name);
    setIds.push(s.id);
    for (const p of s.prompts || []) {
      newItems.push({
        id: crypto.randomUUID(),
        setId: s.id,
        setName: s.name,
        title: p.title || "Prompt",
        promptSnapshot: p.prompt,
        referenceIds: Array.isArray(p.referenceIds) ? [...p.referenceIds] : [],
        strategy: p.strategy || "",
        status: "pending",
        copiedAt: null,
        submittedAt: null
      });
    }
  }

  return saveQueueState({
    id: "active",
    setIds: append ? [...new Set([...(current.setIds || []), ...setIds])] : setIds,
    setNames: append ? [...new Set([...(current.setNames || []), ...setNames])] : setNames,
    items: append ? [...current.items, ...newItems] : newItems,
    cursor: append ? current.cursor : 0,
    status: newItems.length || current.items?.length ? "active" : "idle",
    autoLoadNext: Boolean(current.autoLoadNext)
  });
}

// --- Results ---
async function listResults() {
  const db = await openDB();
  const list = await reqPromise(db.transaction("results", "readonly").objectStore("results").getAll());
  return list.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}
async function saveResult(resObj) {
  const record = {
    id: resObj.id || crypto.randomUUID(),
    queueItemId: resObj.queueItemId || "",
    setName: resObj.setName || "",
    promptSnapshot: resObj.promptSnapshot || "",
    referenceIds: Array.isArray(resObj.referenceIds) ? resObj.referenceIds : [],
    blobId: resObj.blobId || "",
    scores: resObj.scores || { aesthetic: 3, adherence: 3, productReady: 3, repeatability: 3 },
    readinessTags: Array.isArray(resObj.readinessTags) ? resObj.readinessTags : [],
    keep: Boolean(resObj.keep),
    notes: (resObj.notes || "").trim(),
    createdAt: resObj.createdAt || Date.now()
  };
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction("results", "readwrite");
    tx.objectStore("results").put(record);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  notifySync("results");
  return record;
}
async function deleteResult(id) {
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction("results", "readwrite");
    tx.objectStore("results").delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  await reclaimOrphanBlobs();
  notifySync("results");
}

async function reclaimOrphanBlobs() {
  const db = await openDB();
  const assets = await listAssets();
  const results = await listResults();
  const used = new Set([
    ...assets.flatMap((a) => a.blobIds || [a.blobId]).filter(Boolean),
    ...results.map((r) => r.blobId).filter(Boolean)
  ]);

  const tx = db.transaction("blobs", "readwrite");
  const store = tx.objectStore("blobs");
  const allBlobs = await reqPromise(store.getAll());
  for (const b of allBlobs) {
    if (!used.has(b.id)) store.delete(b.id);
  }
}

// --- Storage & Backup ---
async function getStorageEstimate() {
  if (navigator.storage && navigator.storage.estimate) {
    return navigator.storage.estimate();
  }
  return { usage: 0, quota: 0 };
}
async function exportFullBackup() {
  const db = await openDB();
  const [assets, profiles, vaultSets, queueState, results] = await Promise.all([
    listAssets(),
    listProfiles(),
    listVaultSets(),
    getQueueState(),
    listResults()
  ]);
  const blobs = await reqPromise(db.transaction("blobs", "readonly").objectStore("blobs").getAll());

  return {
    app: "StylePilot AI",
    schemaVersion: DB_VERSION,
    exportedAt: new Date().toISOString(),
    data: { assets, profiles, vaultSets, queueState, results, blobs }
  };
}
async function importFullBackup(backupObj, mode = "merge") {
  if (!backupObj || !backupObj.data || typeof backupObj.data !== "object") {
    throw new Error("Invalid StylePilot backup format.");
  }
  const { assets = [], profiles = [], vaultSets = [], queueState = null, results = [], blobs = [] } = backupObj.data;
  const db = await openDB();
  const stores = ["assets", "profiles", "vaultSets", "queueState", "results", "blobs"];

  await new Promise((resolve, reject) => {
    const tx = db.transaction(stores, "readwrite");
    if (mode === "replace") {
      for (const s of stores) tx.objectStore(s).clear();
    }
    for (const b of blobs) tx.objectStore("blobs").put(b);
    for (const a of assets) tx.objectStore("assets").put(a);
    for (const p of profiles) tx.objectStore("profiles").put(p);
    for (const v of vaultSets) tx.objectStore("vaultSets").put(v);
    for (const r of results) tx.objectStore("results").put(r);
    if (queueState && (mode === "replace" || queueState.items?.length)) {
      tx.objectStore("queueState").put({ ...queueState, id: "active" });
    }
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });

  notifySync("all");
}


// === mixer.js ===
// StylePilot AI — 3-Mode Prompt Mixer & Category/Trait Engine
// Uses official Midjourney parameters (--raw, --sref, --sw, --sv, --p, --ar, --s, --c, --w, --no, --seed, --v).
const DEFAULT_CATEGORIES = [
  "PNG Clipart",
  "Wall Art",
  "Die-Cut Sticker",
  "Character",
  "Gothic",
  "Botanical",
  "Cottagecore",
  "Dark Academia",
  "Vintage",
  "Whimsical",
  "Minimalist",
  "Watercolor"
];
const TRAIT_OPTIONS = {
  lighting: ["", "soft diffused studio lighting", "candlelit", "chiaroscuro", "golden hour", "moonlit rim lighting", "flat even lighting"],
  paletteText: ["", "muted sage and cream", "obsidian and crimson", "warm autumn earth tones", "soft pastel palette", "monochrome ink", "jewel tones"],
  mood: ["", "cozy and whimsical", "gothic and melancholic", "eerie and atmospheric", "serene editorial", "bold and playful", "ethereal"],
  medium: ["", "watercolor and ink", "gouache illustration", "vintage etching", "clean vector flat", "oil impasto", "colored pencil"],
  composition: ["", "centered isolated on pure white background", "symmetrical botanical framing", "editorial print with negative space", "die-cut sticker contour"]
};
const NEGATIVE_PRESETS = {
  clipart: "text, watermark, signature, mockup, frame, drop shadow, clutter",
  wallart: "mockup, frame, border, text, watermark",
  sticker: "text, watermark, realistic photo background, drop shadow",
  none: ""
};
function generatePromptBatch({
  mode = "different_styles", // 'different_styles' | 'same_style_subjects' | 'same_style_sweep'
  subject = "",
  subjectsList = [],
  categories = [],
  traits = {}, // { lighting, paletteText, mood, medium, composition }
  modelVersion = "6.1",
  ar = "",
  raw = false,
  draft = false,
  seed = "",
  noTerms = "",
  sv = "",
  lockedProfile = null,
  selectedAssets = [],
  count = 13
}) {
  const traitTokens = [
    traits.medium,
    traits.lighting,
    traits.paletteText,
    traits.mood,
    traits.composition,
    ...categories.filter((c) => !["PNG Clipart", "Wall Art", "Die-Cut Sticker", "Character"].includes(c)).map((c) => `${c.toLowerCase()} aesthetic`)
  ].filter(Boolean);

  const buildPrompt = (sub, opts = {}) => {
    const parts = [sub.trim(), ...traitTokens, ...(opts.extraTraits || [])].filter(Boolean);
    const flags = [];
    if (ar) flags.push(`--ar ${ar}`);
    if (opts.srefs?.length) flags.push(`--sref ${opts.srefs.join(" ")}`);
    if (opts.sw && opts.srefs?.length) flags.push(`--sw ${opts.sw}`);
    if (sv && opts.srefs?.length) flags.push(`--sv ${sv}`);
    if (opts.pCodes?.length) flags.push(`--p ${opts.pCodes.join(" ")}`);
    if (opts.stylize) flags.push(`--s ${opts.stylize}`);
    if (opts.chaos) flags.push(`--c ${opts.chaos}`);
    if (opts.weird) flags.push(`--w ${opts.weird}`);
    if (raw || opts.raw) flags.push("--raw");
    if (draft) flags.push("--draft");
    if (seed) flags.push(`--seed ${seed}`);
    if (noTerms) flags.push(`--no ${noTerms}`);
    if (modelVersion) flags.push(`--v ${modelVersion}`);

    return `${parts.join(", ")} ${flags.join(" ")}`.trim();
  };

  // --- MODE 2: 13 of the Same Style (Multi-Subject Pack) ---
  if (mode === "same_style_subjects") {
    const subjects = subjectsList.filter((s) => s.trim()).slice(0, count);
    if (!subjects.length && subject.trim()) subjects.push(subject.trim());
    if (!subjects.length) return [];

    const srefs = collectCodes(lockedProfile, selectedAssets, "srefCode");
    const pCodes = collectCodes(lockedProfile, selectedAssets, "pCode");
    const sw = lockedProfile?.sw || (srefs.length ? "150" : "");
    const refIds = selectedAssets.map((a) => a.id);

    return subjects.map((sub, i) => ({
      id: crypto.randomUUID(),
      title: `Pack ${String(i + 1).padStart(2, "0")} · ${sub.slice(0, 32)}`,
      strategy: "Same Style Pack",
      prompt: buildPrompt(sub, { srefs, pCodes, sw, stylize: "150" }),
      referenceIds: refIds,
      rationale: `Consistent locked style${lockedProfile ? ` (${lockedProfile.name})` : ""} across subject #${i + 1}.`
    }));
  }

  const cleanSub = subject.trim();
  if (!cleanSub) return [];

  // --- MODE 3: 13 of the Same Style (Parameter Sweep) ---
  if (mode === "same_style_sweep") {
    const srefs = collectCodes(lockedProfile, selectedAssets, "srefCode");
    const pCodes = collectCodes(lockedProfile, selectedAssets, "pCode");
    const refIds = selectedAssets.map((a) => a.id);
    const sweeps = [
      { label: "Baseline Balanced", sw: "150", stylize: "100", chaos: "", weird: "", raw: false },
      { label: "Subtle Style (--sw 50)", sw: "50", stylize: "100", chaos: "", weird: "", raw: false },
      { label: "Light Style (--sw 100)", sw: "100", stylize: "100", chaos: "", weird: "", raw: false },
      { label: "Medium-High Style (--sw 250)", sw: "250", stylize: "150", chaos: "", weird: "", raw: false },
      { label: "Strong Style (--sw 450)", sw: "450", stylize: "150", chaos: "", weird: "", raw: false },
      { label: "Max Style (--sw 800)", sw: "800", stylize: "200", chaos: "", weird: "", raw: false },
      { label: "Literal Stylize (--s 40)", sw: "150", stylize: "40", chaos: "", weird: "", raw: false },
      { label: "High Stylize (--s 350)", sw: "150", stylize: "350", chaos: "", weird: "", raw: false },
      { label: "Ultra Stylize (--s 700)", sw: "150", stylize: "700", chaos: "", weird: "", raw: false },
      { label: "Raw Control (--raw)", sw: "150", stylize: "100", chaos: "", weird: "", raw: true },
      { label: "Raw + Strong Style", sw: "350", stylize: "150", chaos: "", weird: "", raw: true },
      { label: "Controlled Variety (--c 15)", sw: "150", stylize: "200", chaos: "15", weird: "", raw: false },
      { label: "Creative Twist (--w 150)", sw: "150", stylize: "200", chaos: "", weird: "150", raw: false }
    ];

    return sweeps.slice(0, count).map((cfg, i) => ({
      id: crypto.randomUUID(),
      title: `Sweep ${String(i + 1).padStart(2, "0")} · ${cfg.label}`,
      strategy: "Parameter Sweep",
      prompt: buildPrompt(cleanSub, {
        srefs,
        pCodes,
        sw: srefs.length ? cfg.sw : "",
        stylize: cfg.stylize,
        chaos: cfg.chaos,
        weird: cfg.weird,
        raw: cfg.raw
      }),
      referenceIds: refIds,
      rationale: `Locks style/profile and varies ${cfg.label}.`
    }));
  }

  // --- MODE 1: 13 Different Style Combinations ---
  const hypotheses = [];
  const pAssets = selectedAssets.filter((a) => a.pCode);
  const sAssets = selectedAssets.filter((a) => a.srefCode);
  const likes = selectedAssets.filter((a) => a.assetType === "explore_like" || a.assetType === "organize_like");

  hypotheses.push({
    id: crypto.randomUUID(),
    title: "01 · Control Baseline",
    strategy: "Baseline",
    prompt: buildPrompt(cleanSub, { stylize: "100" }),
    referenceIds: [],
    rationale: "Unstyled baseline with your categories and visual traits."
  });

  for (const p of pAssets) {
    hypotheses.push({
      id: crypto.randomUUID(),
      title: `Personalization · ${p.title}`,
      strategy: "Single --p",
      prompt: buildPrompt(cleanSub, { pCodes: [p.pCode], stylize: "150" }),
      referenceIds: [p.id],
      rationale: `Tests --p ${p.pCode} (${p.assetType}).`
    });
  }

  for (const s of sAssets) {
    hypotheses.push({
      id: crypto.randomUUID(),
      title: `Style · ${s.title}`,
      strategy: "Single --sref",
      prompt: buildPrompt(cleanSub, { srefs: [s.srefCode], sw: "150", stylize: "150" }),
      referenceIds: [s.id],
      rationale: `Tests --sref ${s.srefCode} (${s.assetType}).`
    });
  }

  for (const s of sAssets) {
    for (const p of pAssets) {
      if (s.id === p.id) continue;
      hypotheses.push({
        id: crypto.randomUUID(),
        title: `Combo · ${s.title} + ${p.title}`,
        strategy: "--sref + --p",
        prompt: buildPrompt(cleanSub, { srefs: [s.srefCode], pCodes: [p.pCode], sw: "150", stylize: "200" }),
        referenceIds: [s.id, p.id],
        rationale: `Pairs --sref ${s.srefCode} with --p ${p.pCode}.`
      });
    }
  }

  // Pair two different --sref codes together
  for (let i = 0; i < sAssets.length; i++) {
    for (let j = i + 1; j < sAssets.length; j++) {
      hypotheses.push({
        id: crypto.randomUUID(),
        title: `Blend · ${sAssets[i].title} + ${sAssets[j].title}`,
        strategy: "Dual --sref",
        prompt: buildPrompt(cleanSub, {
          srefs: [sAssets[i].srefCode, sAssets[j].srefCode],
          sw: "175",
          stylize: "200"
        }),
        referenceIds: [sAssets[i].id, sAssets[j].id],
        rationale: `Blends two style references together.`
      });
    }
  }

  // Liked-image trait infusions
  if (likes.length) {
    const topTags = collectTopTags(likes, 4);
    if (topTags.length) {
      hypotheses.push({
        id: crypto.randomUUID(),
        title: "Liked Traits · Visual DNA",
        strategy: "Liked Traits",
        prompt: buildPrompt(cleanSub, { extraTraits: topTags, stylize: "200" }),
        referenceIds: likes.map((l) => l.id),
        rationale: `Infuses recurring tags from your liked images: ${topTags.join(", ")}.`
      });
    }
  }

  // Fill remaining slots up to `count` with stylize/weight variations on top available combo
  const topS = sAssets[0]?.srefCode ? [sAssets[0].srefCode] : [];
  const topP = pAssets[0]?.pCode ? [pAssets[0].pCode] : [];
  const topRefs = [sAssets[0]?.id, pAssets[0]?.id].filter(Boolean);
  let step = 1;
  while (hypotheses.length < count) {
    const sVal = String(Math.min(1000, 100 + step * 100));
    const swVal = String(Math.min(800, 100 + step * 75));
    hypotheses.push({
      id: crypto.randomUUID(),
      title: `Variation ${step} · --s ${sVal}`,
      strategy: "Variation",
      prompt: buildPrompt(cleanSub, { srefs: topS, pCodes: topP, sw: topS.length ? swVal : "", stylize: sVal }),
      referenceIds: topRefs,
      rationale: `Balanced variation (--s ${sVal}) to complete your ${count}-prompt set.`
    });
    step++;
  }

  return hypotheses.slice(0, count);
}

function collectCodes(profile, assets, field) {
  const set = new Set();
  if (profile?.[field]) {
    profile[field].split(/\s+/).filter(Boolean).forEach((c) => set.add(c));
  }
  for (const a of assets) {
    if (a[field]) a[field].split(/\s+/).filter(Boolean).forEach((c) => set.add(c));
  }
  return [...set];
}

function collectTopTags(assets, limit = 4) {
  const freq = new Map();
  for (const a of assets) {
    for (const tag of a.tags || []) {
      const t = tag.trim().toLowerCase();
      if (t) freq.set(t, (freq.get(t) || 0) + (a.rating || 3));
    }
  }
  return [...freq.entries()].sort((a, b) => b[1] - a[1]).slice(0, limit).map(([t]) => t);
}


// === gemini_bridge.js ===
// StylePilot AI — Zero-API Gemini Round-Trip Bridge
// Exports DB Digest + Contact Sheet PNG for Gemini, and parses StylePilot Direction JSON back.
function buildGeminiDigestPrompt({ assets = [], profiles = [], results = [] }) {
  const kept = results.filter((r) => r.keep);
  const discarded = results.filter((r) => !r.keep);

  const summarizeAssets = (type, label) => {
    const items = assets.filter((a) => a.assetType === type).slice(0, 15);
    if (!items.length) return `${label}: (none)`;
    return `${label} (${items.length}):\n` + items.map((a) =>
      `- "${a.title}" | rating:${a.rating}/5 | cats:[${(a.categories || []).join(",")}] | tags:[${(a.tags || []).join(",")}] | sref:${a.srefCode || "-"} | p:${a.pCode || "-"}`
    ).join("\n");
  };

  const resultSummary = (list, label) => {
    if (!list.length) return `${label}: (none)`;
    return `${label} (${list.length}):\n` + list.slice(0, 10).map((r) =>
      `- prompt: "${(r.promptSnapshot || "").slice(0, 140)}" | scores:${JSON.stringify(r.scores)} | tags:[${(r.readinessTags || []).join(",")}] | notes:"${r.notes || ""}"`
    ).join("\n");
  };

  return `Analyze my Midjourney creative database and the attached Contact Sheet image (if provided).
Identify what aesthetic patterns I gravitate toward, what separates my Kept results from my Discards, and return a concrete direction my StylePilot extension can import.

=== MY LIBRARY ===
${summarizeAssets("organize_like", "Organize Likes (My Creations)")}
${summarizeAssets("explore_like", "Explore Likes")}
${summarizeAssets("created_style", "My Created Styles (--sref)")}
${summarizeAssets("explore_style", "Explore Liked Styles (--sref)")}
${summarizeAssets("moodboard", "My Moodboards")}
${summarizeAssets("personalization", "My Personalizations (--p)")}

=== SAVED PROFILES ===
${profiles.slice(0, 8).map((p) => `- ${p.name}: sref=${p.srefCode || "-"}, p=${p.pCode || "-"}, cats=[${(p.categories || []).join(",")}]`).join("\n") || "(none)"}

=== EXPERIMENT RESULTS ===
${resultSummary(kept, "KEPT WINNERS")}
${resultSummary(discarded, "DISCARDED")}

After your analysis, output a valid JSON block wrapped in \`\`\`json ... \`\`\` matching this exact schema so I can paste it back into StylePilot:
{
  "profileName": "Short descriptive name",
  "categories": ["Category1", "Category2"],
  "traits": {
    "lighting": "...",
    "paletteText": "...",
    "mood": "...",
    "medium": "...",
    "composition": "..."
  },
  "recommendedSref": "",
  "recommendedP": "",
  "noTerms": "comma, separated, exclusions",
  "prompts": [
    "full midjourney prompt 1 --ar 1:1 --v 6.1",
    "full midjourney prompt 2 --ar 1:1 --v 6.1"
  ]
}`;
}
async function generateContactSheetPng(results, blobsMap) {
  const kept = results.filter((r) => r.keep && r.blobId && blobsMap.has(r.blobId)).slice(0, 6);
  const disc = results.filter((r) => !r.keep && r.blobId && blobsMap.has(r.blobId)).slice(0, 6);
  const items = [
    ...kept.map((r) => ({ label: "KEEP", color: "#a7f3d0", thumb: blobsMap.get(r.blobId).thumbUrl })),
    ...disc.map((r) => ({ label: "DISCARD", color: "#fecaca", thumb: blobsMap.get(r.blobId).thumbUrl }))
  ];
  if (!items.length) return null;

  const cols = 3;
  const cellW = 240;
  const cellH = 264;
  const rows = Math.ceil(items.length / cols);
  const canvas = document.createElement("canvas");
  canvas.width = cols * cellW;
  canvas.height = rows * cellH;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#0d0f14";
  ctx.fillRect(0, 0, canvas.width, canvas.height);

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const x = (i % cols) * cellW;
    const y = Math.floor(i / cols) * cellH;
    await new Promise((resolve) => {
      const img = new Image();
      img.onload = () => {
        ctx.drawImage(img, x + 8, y + 28, cellW - 16, cellH - 36);
        ctx.fillStyle = item.color;
        ctx.font = "bold 14px sans-serif";
        ctx.fillText(`#${i + 1} ${item.label}`, x + 10, y + 20);
        resolve();
      };
      img.onerror = resolve;
      img.src = item.thumb;
    });
  }

  return canvas.toDataURL("image/png");
}
function parseGeminiDirection(rawText) {
  const text = (rawText || "").trim();
  if (!text) throw new Error("Paste Gemini's response first.");

  const fenceMatch = text.match(/```json\s*([\s\S]*?)```/i) || text.match(/(\{[\s\S]*\})/);
  if (!fenceMatch) {
    throw new Error("Could not find a JSON block in Gemini's output.");
  }

  const obj = JSON.parse(fenceMatch[1]);
  return {
    profileName: String(obj.profileName || "Gemini Direction").trim(),
    categories: Array.isArray(obj.categories) ? obj.categories.map(String) : [],
    traits: obj.traits && typeof obj.traits === "object" ? obj.traits : {},
    recommendedSref: String(obj.recommendedSref || "").trim(),
    recommendedP: String(obj.recommendedP || "").trim(),
    noTerms: String(obj.noTerms || "").trim(),
    prompts: Array.isArray(obj.prompts) ? obj.prompts.map(String).filter(Boolean) : []
  };
}


// === drive_sync.js ===
// StylePilot AI — Google Drive Lightweight Sync (Thumbnails + Metadata Only)
// Keeps full-resolution originals on Desktop while syncing 440px thumbnails & all metadata.

const SYNC_FILENAME = "stylepilot-sync.json";
const DRIVE_SCOPE = "https://www.googleapis.com/auth/drive.appdata";
async function getDriveConfig() {
  const res = await chrome.storage.local.get("driveSyncConfig");
  return res.driveSyncConfig || { clientId: "", lastSyncAt: null };
}
async function saveDriveConfig(cfg) {
  const prev = await getDriveConfig();
  const next = { ...prev, ...cfg };
  await chrome.storage.local.set({ driveSyncConfig: next });
  return next;
}
function getExpectedRedirectUri() {
  if (typeof chrome !== "undefined" && chrome.identity && chrome.identity.getRedirectURL) {
    return chrome.identity.getRedirectURL("oauth2");
  }
  return `${location.origin}${location.pathname}`;
}
async function authenticateGoogleDrive(clientId) {
  const cleanId = (clientId || "").trim();
  if (!cleanId) throw new Error("Enter your Google OAuth Client ID first.");

  const redirectUri = getExpectedRedirectUri();
  const state = crypto.randomUUID();
  const authUrl =
    `https://accounts.google.com/o/oauth2/v2/auth` +
    `?client_id=${encodeURIComponent(cleanId)}` +
    `&redirect_uri=${encodeURIComponent(redirectUri)}` +
    `&response_type=token` +
    `&scope=${encodeURIComponent(DRIVE_SCOPE)}` +
    `&include_granted_scopes=true` +
    `&state=${encodeURIComponent(state)}`;

  if (typeof chrome !== "undefined" && chrome.identity && chrome.identity.launchWebAuthFlow) {
    const responseUrl = await new Promise((resolve, reject) => {
      chrome.identity.launchWebAuthFlow({ url: authUrl, interactive: true }, (url) => {
        if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message));
        else resolve(url);
      });
    });
    return extractTokenFromUrl(responseUrl);
  }

  return new Promise((resolve, reject) => {
    const popup = window.open(authUrl, "stylepilot-gdrive-auth", "width=520,height=640");
    if (!popup) {
      reject(new Error("Popup blocked. Allow popups for this site and try again."));
      return;
    }
    const timer = setInterval(() => {
      try {
        if (popup.closed) {
          clearInterval(timer);
          reject(new Error("Sign-in window was closed."));
          return;
        }
        if (popup.location.href.startsWith(redirectUri) && popup.location.hash.includes("access_token=")) {
          const href = popup.location.href;
          popup.close();
          clearInterval(timer);
          resolve(extractTokenFromUrl(href));
        }
      } catch {
        // Cross-origin while user is on accounts.google.com
      }
    }, 350);
  });
}

function extractTokenFromUrl(url) {
  const hash = (url || "").split("#")[1] || "";
  const params = new URLSearchParams(hash);
  const token = params.get("access_token");
  if (!token) throw new Error("No access token returned from Google.");
  return token;
}

async function findSyncFileId(token) {
  const q = encodeURIComponent(`name='${SYNC_FILENAME}' and trashed=false`);
  const url = `https://www.googleapis.com/drive/v3/files?spaces=appDataFolder&q=${q}&fields=files(id,name,modifiedTime)`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Drive search failed (${res.status}).`);
  const data = await res.json();
  return data.files?.[0]?.id || null;
}

async function downloadSyncFile(token, fileId) {
  const url = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`;
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new Error(`Drive download failed (${res.status}).`);
  return res.json();
}

async function uploadSyncFile(token, fileId, payloadObj) {
  const metadata = fileId ? { name: SYNC_FILENAME } : { name: SYNC_FILENAME, parents: ["appDataFolder"] };
  const boundary = "stylepilot_boundary_" + Date.now();
  const body =
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
    JSON.stringify(metadata) +
    `\r\n--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
    JSON.stringify(payloadObj) +
    `\r\n--${boundary}--`;

  const url = fileId
    ? `https://www.googleapis.com/upload/drive/v3/files/${fileId}?uploadType=multipart`
    : `https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart`;

  const res = await fetch(url, {
    method: fileId ? "PATCH" : "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": `multipart/related; boundary=${boundary}`
    },
    body
  });
  if (!res.ok) throw new Error(`Drive upload failed (${res.status}).`);
  return res.json();
}

// Strip full-res dataUrl before uploading to Google Drive (keep 440px thumbUrl + hash + metadata)
function stripFullResForDrive(snap) {
  const d = snap.data || {};
  return {
    ...snap,
    syncMode: "thumbnails_and_metadata",
    data: {
      ...d,
      blobs: (d.blobs || []).map(({ dataUrl, ...rest }) => rest)
    }
  };
}

function mergeByIdAndTimestamp(localList = [], remoteList = []) {
  const map = new Map();
  for (const item of [...remoteList, ...localList]) {
    if (!item?.id) continue;
    const prev = map.get(item.id);
    if (!prev || (item.updatedAt || item.createdAt || 0) >= (prev.updatedAt || prev.createdAt || 0)) {
      map.set(item.id, item);
    }
  }
  return [...map.values()];
}

function mergeBlobsPreservingFullRes(localBlobs = [], remoteBlobs = []) {
  const map = new Map();
  for (const b of remoteBlobs) {
    if (b?.id) map.set(b.id, b);
  }
  for (const b of localBlobs) {
    if (!b?.id) continue;
    const existing = map.get(b.id);
    // Always preserve local full-res dataUrl on Desktop if present
    map.set(b.id, existing ? { ...existing, ...b, dataUrl: b.dataUrl || existing.dataUrl } : b);
  }
  return [...map.values()];
}
function mergeSnapshots(localSnap, remoteSnap) {
  const l = localSnap.data || {};
  const r = remoteSnap?.data || {};
  const lq = l.queueState || {};
  const rq = r.queueState || {};
  const newerQueue = (lq.updatedAt || 0) >= (rq.updatedAt || 0) ? lq : rq;

  return {
    app: "StylePilot AI",
    schemaVersion: Math.max(localSnap.schemaVersion || 2, remoteSnap?.schemaVersion || 2),
    exportedAt: new Date().toISOString(),
    data: {
      assets: mergeByIdAndTimestamp(l.assets, r.assets),
      profiles: mergeByIdAndTimestamp(l.profiles, r.profiles),
      vaultSets: mergeByIdAndTimestamp(l.vaultSets, r.vaultSets),
      results: mergeByIdAndTimestamp(l.results, r.results),
      blobs: mergeBlobsPreservingFullRes(l.blobs, r.blobs),
      queueState: newerQueue
    }
  };
}
async function runGoogleDriveSync({ token, mode = "merge", exportFullBackup, importFullBackup }) {
  const localSnap = await exportFullBackup();
  const fileId = await findSyncFileId(token);

  if (mode === "push") {
    await uploadSyncFile(token, fileId, stripFullResForDrive(localSnap));
    await saveDriveConfig({ lastSyncAt: new Date().toISOString() });
    return { action: "pushed (thumbnails + metadata)", counts: summarizeCounts(localSnap) };
  }

  if (!fileId) {
    if (mode === "pull") throw new Error("No StylePilot sync file found in Google Drive yet.");
    await uploadSyncFile(token, null, stripFullResForDrive(localSnap));
    await saveDriveConfig({ lastSyncAt: new Date().toISOString() });
    return { action: "initialized (thumbnails + metadata)", counts: summarizeCounts(localSnap) };
  }

  const remoteSnap = await downloadSyncFile(token, fileId);
  const finalSnap =
    mode === "pull"
      ? {
          ...remoteSnap,
          data: {
            ...remoteSnap.data,
            blobs: mergeBlobsPreservingFullRes(localSnap.data?.blobs, remoteSnap.data?.blobs)
          }
        }
      : mergeSnapshots(localSnap, remoteSnap);

  await importFullBackup(finalSnap, "replace");
  if (mode === "merge") {
    await uploadSyncFile(token, fileId, stripFullResForDrive(finalSnap));
  }
  await saveDriveConfig({ lastSyncAt: new Date().toISOString() });
  return { action: mode === "pull" ? "pulled" : "merged", counts: summarizeCounts(finalSnap) };
}

function summarizeCounts(snap) {
  const d = snap.data || {};
  return {
    assets: (d.assets || []).length,
    profiles: (d.profiles || []).length,
    vaultSets: (d.vaultSets || []).length,
    results: (d.results || []).length
  };
}


// === dashboard.js ===







const el = (id) => document.getElementById(id);

const BUCKET_LABELS = {
  organize_like: "Organize Likes",
  explore_like: "Explore Likes",
  explore_style: "Explore Styles",
  created_style: "Created Styles",
  moodboard: "Moodboard",
  personalization: "Personalization"
};

const state = {
  view: "library",
  libraryType: "all",
  librarySearch: "",
  libraryCategory: "",
  libraryColor: "",
  libraryMinRating: 0,
  selectedAssetIds: new Set(),
  selectedMixCategories: new Set(["PNG Clipart"]),
  customCategories: [],
  assets: [],
  blobs: new Map(),
  profiles: [],
  vaultSets: [],
  selectedVaultIds: new Set(),
  queueState: { items: [], cursor: 0, status: "idle", setNames: [] },
  results: [],
  generatedHypotheses: [],
  blindMode: false
};

function showToast(msg) {
  const t = el("toast");
  t.textContent = msg;
  t.classList.remove("hidden");
  clearTimeout(showToast._timer);
  showToast._timer = setTimeout(() => t.classList.add("hidden"), 2600);
}

function getAllCategories() {
  const fromAssets = state.assets.flatMap((a) => a.categories || []);
  const fromProfiles = state.profiles.flatMap((p) => p.categories || []);
  return [...new Set([...DEFAULT_CATEGORIES, ...state.customCategories, ...fromAssets, ...fromProfiles])];
}

function populateTraitDatalists() {
  const map = {
    "dl-lighting": TRAIT_OPTIONS.lighting,
    "dl-palette": TRAIT_OPTIONS.paletteText,
    "dl-mood": TRAIT_OPTIONS.mood,
    "dl-medium": TRAIT_OPTIONS.medium,
    "dl-composition": TRAIT_OPTIONS.composition
  };
  for (const [id, opts] of Object.entries(map)) {
    const dl = el(id);
    dl.replaceChildren();
    for (const o of opts.filter(Boolean)) {
      const opt = document.createElement("option");
      opt.value = o;
      dl.appendChild(opt);
    }
  }
}

async function refreshAll() {
  const stored = await chrome.storage.local.get("customCategories");
  state.customCategories = stored.customCategories || [];

  const [assets, blobs, profiles, vaultSets, queueState, results, est] = await Promise.all([
    listAssets(), getAllBlobsMap(), listProfiles(), listVaultSets(), getQueueState(), listResults(), getStorageEstimate()
  ]);

  state.assets = assets;
  state.blobs = blobs;
  state.profiles = profiles;
  state.vaultSets = vaultSets;
  state.queueState = queueState;
  state.results = results;

  el("count-library").textContent = assets.length;
  el("count-profiles").textContent = profiles.length;
  el("count-vault").textContent = vaultSets.length;
  el("count-queue").textContent = (queueState.items || []).length;
  el("count-results").textContent = results.length;

  if (est.quota) {
    el("storage-info").textContent = `Storage: ${(est.usage / 1048576).toFixed(1)} / ${(est.quota / 1048576).toFixed(0)} MB`;
  } else {
    el("storage-info").textContent = "Storage: Local IndexedDB";
  }

  refreshCategoryFilterDropdown();
  renderCurrentView();
  renderQuickCaptures();
}

function refreshCategoryFilterDropdown() {
  const sel = el("library-category-filter");
  const prev = sel.value;
  sel.replaceChildren();
  const allOpt = document.createElement("option");
  allOpt.value = "";
  allOpt.textContent = "All Categories";
  sel.appendChild(allOpt);
  for (const c of getAllCategories()) {
    const opt = document.createElement("option");
    opt.value = c;
    opt.textContent = c;
    sel.appendChild(opt);
  }
  sel.value = prev;
}

function renderCurrentView() {
  if (state.view === "library") renderLibrary();
  if (state.view === "profiles") renderProfiles();
  if (state.view === "mixer") renderMixerView();
  if (state.view === "vault") renderVault();
  if (state.view === "queue") renderQueueView();
  if (state.view === "winners") renderWinnersView();
}

function switchView(viewName) {
  state.view = viewName;
  document.querySelectorAll(".nav-btn").forEach((b) => b.classList.toggle("active", b.dataset.view === viewName));
  document.querySelectorAll(".view").forEach((v) => v.classList.add("hidden"));
  el(`view-${viewName}`).classList.remove("hidden");
  renderCurrentView();
}

document.querySelectorAll(".nav-btn").forEach((btn) => {
  btn.addEventListener("click", () => switchView(btn.dataset.view));
});

el("btn-open-sidepanel").addEventListener("click", async () => { switchView("queue"); return;
  if (chrome.sidePanel?.open) {
    const win = await chrome.windows.getCurrent();
    chrome.sidePanel.open({ windowId: win.id }).catch(() => showToast("Click the StylePilot toolbar icon to open the Side Panel."));
  } else {
    showToast("Click the StylePilot toolbar icon to open the Side Panel.");
  }
});

// --- Quick Capture Inbox ---
async function renderQuickCaptures() {
  const { quickCaptures = [] } = await chrome.storage.local.get("quickCaptures");
  const banner = el("inbox-banner");
  const itemsEl = el("inbox-banner-items");
  if (!quickCaptures.length) {
    banner.classList.add("hidden");
    return;
  }
  banner.classList.remove("hidden");
  el("inbox-banner-count").textContent = ` (${quickCaptures.length} captured)`;
  itemsEl.replaceChildren();
  for (const cap of quickCaptures.slice(0, 6)) {
    const chip = document.createElement("button");
    chip.className = "btn btn-sm";
    chip.textContent = `+ Import: ${(cap.text || cap.imageUrl || "").slice(0, 44)}`;
    chip.addEventListener("click", () => {
      openAssetModal(null, {
        assetType: "explore_like",
        title: cap.type === "text" ? "Captured Prompt" : "Captured Reference",
        prompt: cap.text || "",
        sourceUrl: cap.sourceUrl || cap.imageUrl || ""
      });
    });
    itemsEl.appendChild(chip);
  }
}

el("btn-clear-captures").addEventListener("click", async () => {
  await chrome.storage.local.set({ quickCaptures: [] });
  renderQuickCaptures();
});

// --- Batch Image & ZIP Import ---
async function handleIncomingFiles(fileList) {
  const targetBucket = el("import-target-bucket").value || "organize_like";
  const filesToImport = [];

  for (const f of fileList) {
    if (f.name.toLowerCase().endsWith(".zip") || f.type === "application/zip") {
      try {
        const extracted = await extractImagesFromZip(f);
        filesToImport.push(...extracted);
      } catch (err) {
        showToast(`ZIP error (${f.name}): ${err.message}`);
      }
    } else if (f.type.startsWith("image/")) {
      filesToImport.push(f);
    }
  }

  let imported = 0;
  let skippedDupes = 0;
  for (const file of filesToImport) {
    const [blobRes, meta] = await Promise.all([saveImageFileAsBlob(file), inspectImageFile(file)]);
    const alreadyInLibrary = state.assets.some(
      (a) => (a.blobIds && a.blobIds.includes(blobRes.blobId)) || a.blobId === blobRes.blobId
    );
    if (alreadyInLibrary) {
      skippedDupes++;
      continue;
    }
    const { palette, colorFamily } = await extractDominantPalette(blobRes.thumbUrl || blobRes.dataUrl);
    const ex = meta.extracted;

    await saveAsset({
      assetType: targetBucket,
      title: file.name.replace(/\.[^.]+$/, ""),
      blobIds: [blobRes.blobId],
      palette,
      colorFamily,
      prompt: ex.prompt,
      pCode: ex.pCodes.join(" "),
      srefCode: ex.srefCodes.join(" "),
      sv: ex.sv,
      modelVersion: ex.modelVersion,
      categories: [],
      tags: [],
      rating: 4,
      provenance: meta.provenance
    });
    imported++;
  }

  showToast(`Imported ${imported} new into ${BUCKET_LABELS[targetBucket]}${skippedDupes ? ` (${skippedDupes} duplicate(s) skipped)` : ""}.`);
  await refreshAll();
}

el("file-import-input").addEventListener("change", (e) => {
  if (e.target.files?.length) handleIncomingFiles(e.target.files);
  e.target.value = "";
});

const dropzone = el("dropzone");
dropzone.addEventListener("dragover", (e) => { e.preventDefault(); dropzone.classList.add("dragover"); });
dropzone.addEventListener("dragleave", () => dropzone.classList.remove("dragover"));
dropzone.addEventListener("drop", (e) => {
  e.preventDefault();
  dropzone.classList.remove("dragover");
  if (e.dataTransfer.files?.length) handleIncomingFiles(e.dataTransfer.files);
});

// --- Visual Library ---
document.querySelectorAll("#library-type-pills .pill").forEach((pill) => {
  pill.addEventListener("click", () => {
    document.querySelectorAll("#library-type-pills .pill").forEach((p) => p.classList.remove("active"));
    pill.classList.add("active");
    state.libraryType = pill.dataset.type;
    renderLibrary();
  });
});

el("library-search").addEventListener("input", (e) => { state.librarySearch = e.target.value.toLowerCase(); renderLibrary(); });
el("library-category-filter").addEventListener("change", (e) => { state.libraryCategory = e.target.value; renderLibrary(); });
el("library-color-filter").addEventListener("change", (e) => { state.libraryColor = e.target.value; renderLibrary(); });
el("library-min-rating").addEventListener("change", (e) => { state.libraryMinRating = Number(e.target.value); renderLibrary(); });

function updateBatchBar() {
  const n = state.selectedAssetIds.size;
  el("batch-bar").classList.toggle("hidden", n === 0);
  el("batch-count").textContent = `${n} selected`;
}

function renderLibrary() {
  const grid = el("library-grid");
  grid.replaceChildren();
  updateBatchBar();

  const filtered = state.assets.filter((a) => {
    if (state.libraryType !== "all" && a.assetType !== state.libraryType) return false;
    if ((a.rating || 0) < state.libraryMinRating) return false;
    if (state.libraryCategory && !(a.categories || []).includes(state.libraryCategory)) return false;
    if (state.libraryColor && a.colorFamily !== state.libraryColor) return false;
    if (state.librarySearch) {
      const hay = `${a.title} ${a.pCode} ${a.srefCode} ${a.prompt} ${(a.categories || []).join(" ")} ${(a.tags || []).join(" ")}`.toLowerCase();
      if (!hay.includes(state.librarySearch)) return false;
    }
    return true;
  });

  if (!filtered.length) {
    const empty = document.createElement("div");
    empty.className = "card";
    empty.style.gridColumn = "1 / -1";
    empty.textContent = "No matching assets yet. Drop images or a Midjourney Organize .zip above, or click '+ Add Code / Board'.";
    grid.appendChild(empty);
    return;
  }

  for (const a of filtered) {
    const card = document.createElement("div");
    card.className = `asset-card${state.selectedAssetIds.has(a.id) ? " selected" : ""}`;

    const blobIds = (a.blobIds && a.blobIds.length ? a.blobIds : a.blobId ? [a.blobId] : []).filter((id) => state.blobs.has(id));
    if (blobIds.length > 1) {
      const cg = document.createElement("div");
      cg.className = "collage-grid";
      for (const id of blobIds.slice(0, 4)) {
        const img = document.createElement("img");
        img.src = state.blobs.get(id).thumbUrl;
        img.alt = a.title;
        cg.appendChild(img);
      }
      card.appendChild(cg);
    } else if (blobIds.length === 1) {
      const img = document.createElement("img");
      img.className = "asset-thumb";
      img.src = state.blobs.get(blobIds[0]).thumbUrl;
      img.alt = a.title;
      card.appendChild(img);
    } else {
      const ph = document.createElement("div");
      ph.className = "asset-thumb-placeholder";
      ph.textContent = a.srefCode ? `--sref ${a.srefCode}` : a.pCode ? `--p ${a.pCode}` : BUCKET_LABELS[a.assetType] || a.assetType;
      card.appendChild(ph);
    }

    if (a.palette?.length) {
      const strip = document.createElement("div");
      strip.className = "swatch-strip";
      for (const hex of a.palette) {
        const s = document.createElement("span");
        s.style.background = hex;
        s.title = hex;
        strip.appendChild(s);
      }
      card.appendChild(strip);
    }

    const body = document.createElement("div");
    body.className = "asset-body";

    const top = document.createElement("div");
    top.className = "row-between";
    const leftTop = document.createElement("label");
    leftTop.className = "row";
    leftTop.style.cursor = "pointer";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = state.selectedAssetIds.has(a.id);
    cb.addEventListener("change", () => {
      if (cb.checked) state.selectedAssetIds.add(a.id);
      else state.selectedAssetIds.delete(a.id);
      card.classList.toggle("selected", cb.checked);
      updateBatchBar();
    });
    const badge = document.createElement("span");
    badge.className = `badge badge-${a.assetType}`;
    badge.textContent = BUCKET_LABELS[a.assetType] || a.assetType;
    leftTop.append(cb, badge);

    const stars = document.createElement("span");
    stars.style.color = "var(--pale-amber)";
    stars.textContent = "★".repeat(a.rating || 3);
    top.append(leftTop, stars);
    body.appendChild(top);

    const title = document.createElement("div");
    title.style.fontWeight = "700";
    title.textContent = a.title;
    body.appendChild(title);

    if (a.srefCode || a.pCode) {
      const codes = document.createElement("div");
      codes.className = "mono";
      codes.style.color = "var(--pale-lavender)";
      codes.textContent = [a.srefCode ? `--sref ${a.srefCode}` : "", a.pCode ? `--p ${a.pCode}` : ""].filter(Boolean).join(" · ");
      body.appendChild(codes);
    }

    const catsAndTags = [...(a.categories || []), ...(a.tags || [])].slice(0, 5);
    if (catsAndTags.length) {
      const tl = document.createElement("div");
      tl.className = "tag-list";
      for (const t of catsAndTags) {
        const sp = document.createElement("span");
        sp.className = "tag";
        sp.textContent = t;
        tl.appendChild(sp);
      }
      body.appendChild(tl);
    }

    const editBtn = document.createElement("button");
    editBtn.className = "btn btn-sm";
    editBtn.style.marginTop = "auto";
    editBtn.textContent = "Inspect / Edit";
    editBtn.addEventListener("click", () => openAssetModal(a));
    body.appendChild(editBtn);

    card.appendChild(body);
    grid.appendChild(card);
  }
}

// Batch actions
el("btn-batch-clear").addEventListener("click", () => { state.selectedAssetIds.clear(); renderLibrary(); });
el("btn-batch-cat").addEventListener("click", async () => {
  const cat = el("batch-cat-input").value.trim();
  if (!cat) return;
  for (const id of state.selectedAssetIds) {
    const a = state.assets.find((x) => x.id === id);
    if (a) await saveAsset({ ...a, categories: [...new Set([...(a.categories || []), cat])] });
  }
  el("batch-cat-input").value = "";
  showToast(`Added category "${cat}" to selected assets.`);
  await refreshAll();
});
el("btn-batch-tag").addEventListener("click", async () => {
  const tag = el("batch-tag-input").value.trim();
  if (!tag) return;
  for (const id of state.selectedAssetIds) {
    const a = state.assets.find((x) => x.id === id);
    if (a) await saveAsset({ ...a, tags: [...new Set([...(a.tags || []), tag])] });
  }
  el("batch-tag-input").value = "";
  showToast(`Added tag "${tag}" to selected assets.`);
  await refreshAll();
});
el("btn-batch-mixer").addEventListener("click", () => {
  switchView("mixer");
  showToast("Selected assets checked in Style Mixer.");
});
el("btn-batch-compare").addEventListener("click", () => {
  const chosen = [...state.selectedAssetIds].slice(0, 2).map((id) => state.assets.find((a) => a.id === id)).filter(Boolean);
  if (chosen.length < 2) { showToast("Select 2 items to compare side-by-side."); return; }
  const cg = el("compare-grid");
  cg.replaceChildren();
  for (const item of chosen) {
    const col = document.createElement("div");
    col.className = "card-raised";
    const bId = item.blobIds?.[0] || item.blobId;
    if (bId && state.blobs.has(bId)) {
      const img = document.createElement("img");
      img.src = (state.blobs.get(bId).dataUrl || state.blobs.get(bId).thumbUrl);
      img.style.width = "100%";
      img.style.borderRadius = "8px";
      col.appendChild(img);
    }
    const h = document.createElement("h3");
    h.textContent = item.title;
    const p = document.createElement("div");
    p.className = "mono";
    p.style.color = "var(--text-muted)";
    p.textContent = item.prompt || `${item.srefCode || ""} ${item.pCode || ""}`;
    col.append(h, p);
    cg.appendChild(col);
  }
  el("modal-compare").classList.remove("hidden");
});
el("btn-close-compare").addEventListener("click", () => el("modal-compare").classList.add("hidden"));

// --- Asset Modal ---
el("btn-add-asset").addEventListener("click", () => openAssetModal(null));
el("btn-close-asset-modal").addEventListener("click", () => el("modal-asset").classList.add("hidden"));
el("btn-cancel-asset").addEventListener("click", () => el("modal-asset").classList.add("hidden"));

function openAssetModal(asset, prefill = {}) {
  const d = asset || prefill;
  el("modal-asset-title").textContent = asset ? "Edit Asset" : "Add Style / Moodboard / Personalization";
  el("asset-id").value = asset?.id || "";
  el("asset-blob-ids").value = JSON.stringify(d.blobIds || (d.blobId ? [d.blobId] : []));
  el("asset-type").value = d.assetType || "created_style";
  el("asset-rating").value = String(d.rating || 4);
  el("asset-title").value = d.title || "";
  el("asset-pcode").value = d.pCode || "";
  el("asset-sref").value = d.srefCode || "";
  el("asset-categories").value = (d.categories || []).join(", ");
  el("asset-tags").value = (d.tags || []).join(", ");
  el("asset-prompt").value = d.prompt || "";
  el("asset-source").value = d.sourceUrl || "";
  el("asset-samples-file").value = "";
  const prov = asset?.provenance ? Object.entries(asset.provenance).map(([k, v]) => `${k}: ${v}`).join(" · ") : "Provenance: user-entered";
  el("asset-provenance-box").textContent = prov;
  el("btn-delete-asset").classList.toggle("hidden", !asset);
  el("modal-asset").classList.remove("hidden");
}

el("form-asset").addEventListener("submit", async (e) => {
  e.preventDefault();
  let blobIds = [];
  try { blobIds = JSON.parse(el("asset-blob-ids").value || "[]"); } catch {}
  let palette = [];
  let colorFamily = "Neutral";

  const sampleFiles = el("asset-samples-file").files;
  if (sampleFiles?.length) {
    const newIds = [];
    for (const f of [...sampleFiles].slice(0, 4)) {
      const res = await saveImageFileAsBlob(f);
      newIds.push(res.blobId);
      if (!palette.length) {
        const pal = await extractDominantPalette(res.thumbUrl || res.dataUrl);
        palette = pal.palette;
        colorFamily = pal.colorFamily;
      }
    }
    blobIds = [...newIds, ...blobIds].slice(0, 4);
  }

  const parsed = parseMidjourneyPrompt(el("asset-prompt").value);
  await saveAsset({
    id: el("asset-id").value || undefined,
    blobIds,
    palette: palette.length ? palette : undefined,
    colorFamily,
    assetType: el("asset-type").value,
    rating: Number(el("asset-rating").value),
    title: el("asset-title").value,
    pCode: el("asset-pcode").value.trim() || parsed.pCodes.join(" "),
    srefCode: el("asset-sref").value.trim() || parsed.srefCodes.join(" "),
    categories: el("asset-categories").value.split(",").map((s) => s.trim()).filter(Boolean),
    tags: el("asset-tags").value.split(",").map((s) => s.trim()).filter(Boolean),
    prompt: el("asset-prompt").value,
    sourceUrl: el("asset-source").value
  });

  el("modal-asset").classList.add("hidden");
  showToast("Asset saved.");
  await refreshAll();
});

el("btn-delete-asset").addEventListener("click", async () => {
  const id = el("asset-id").value;
  if (!id) return;
  await deleteAsset(id);
  el("modal-asset").classList.add("hidden");
  showToast("Asset deleted.");
  await refreshAll();
});

// --- Style Profiles ---
el("btn-new-profile").addEventListener("click", () => openProfileModal(null));
el("btn-close-profile-modal").addEventListener("click", () => el("modal-profile").classList.add("hidden"));

function openProfileModal(prof) {
  el("prof-id").value = prof?.id || "";
  el("prof-name").value = prof?.name || "";
  el("prof-sref").value = prof?.srefCode || "";
  el("prof-p").value = prof?.pCode || "";
  el("prof-sw").value = prof?.sw || "150";
  el("prof-categories").value = (prof?.categories || []).join(", ");
  el("prof-ar").value = prof?.ar || "1:1";
  el("prof-lighting").value = prof?.lighting || "";
  el("prof-palette").value = prof?.paletteText || "";
  el("prof-mood").value = prof?.mood || "";
  el("prof-medium").value = prof?.medium || "";
  el("prof-composition").value = prof?.composition || "";
  el("prof-no").value = prof?.noTerms || "";
  el("modal-profile").classList.remove("hidden");
}

el("form-profile").addEventListener("submit", async (e) => {
  e.preventDefault();
  await saveProfile({
    id: el("prof-id").value || undefined,
    name: el("prof-name").value,
    srefCode: el("prof-sref").value,
    pCode: el("prof-p").value,
    sw: el("prof-sw").value,
    categories: el("prof-categories").value.split(",").map((s) => s.trim()).filter(Boolean),
    ar: el("prof-ar").value,
    lighting: el("prof-lighting").value,
    paletteText: el("prof-palette").value,
    mood: el("prof-mood").value,
    medium: el("prof-medium").value,
    composition: el("prof-composition").value,
    noTerms: el("prof-no").value
  });
  el("modal-profile").classList.add("hidden");
  showToast("Style Profile saved.");
  await refreshAll();
});

function renderProfiles() {
  const grid = el("profiles-grid");
  grid.replaceChildren();
  if (!state.profiles.length) {
    const empty = document.createElement("div");
    empty.className = "card";
    empty.style.gridColumn = "1 / -1";
    empty.textContent = "No Style Profiles yet. Create one to bundle your favorite --sref, --p, categories, and traits into 1 click.";
    grid.appendChild(empty);
    return;
  }

  for (const p of state.profiles) {
    const card = document.createElement("div");
    card.className = "card form-grid";
    const title = document.createElement("strong");
    title.style.fontSize = "17px";
    title.textContent = p.name;
    const codes = document.createElement("div");
    codes.className = "mono";
    codes.style.color = "var(--pale-lavender)";
    codes.textContent = [p.srefCode ? `--sref ${p.srefCode}` : "", p.pCode ? `--p ${p.pCode}` : "", p.ar ? `--ar ${p.ar}` : ""].filter(Boolean).join(" · ") || "Trait-based profile";
    const traits = document.createElement("div");
    traits.style.fontSize = "14px";
    traits.style.color = "var(--text-muted)";
    traits.textContent = [p.lighting, p.paletteText, p.mood, p.medium].filter(Boolean).join(" · ") || "No visual traits set";

    const actions = document.createElement("div");
    actions.className = "row";
    const loadBtn = document.createElement("button");
    loadBtn.className = "btn btn-sm btn-primary";
    loadBtn.textContent = "Load in Mixer";
    loadBtn.addEventListener("click", () => {
      switchView("mixer");
      el("mix-profile-select").value = p.id;
      applyProfileToMixer(p);
    });
    const editBtn = document.createElement("button");
    editBtn.className = "btn btn-sm";
    editBtn.textContent = "Edit";
    editBtn.addEventListener("click", () => openProfileModal(p));
    const delBtn = document.createElement("button");
    delBtn.className = "btn btn-sm btn-danger";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", async () => { await deleteProfile(p.id); await refreshAll(); });
    actions.append(loadBtn, editBtn, delBtn);

    card.append(title, codes, traits, actions);
    grid.appendChild(card);
  }
}

// --- Style Mixer ---
el("mix-mode").addEventListener("change", (e) => {
  const isMulti = e.target.value === "same_style_subjects";
  el("mix-single-subject-wrap").classList.toggle("hidden", isMulti);
  el("mix-multi-subject-wrap").classList.toggle("hidden", !isMulti);
});

el("mix-neg-preset").addEventListener("change", (e) => {
  el("mix-no-terms").value = NEGATIVE_PRESETS[e.target.value] ?? "";
});

el("mix-profile-select").addEventListener("change", (e) => {
  const prof = state.profiles.find((p) => p.id === e.target.value);
  if (prof) applyProfileToMixer(prof);
});

function applyProfileToMixer(p) {
  state.selectedMixCategories = new Set(p.categories || []);
  el("mix-lighting").value = p.lighting || "";
  el("mix-palette").value = p.paletteText || "";
  el("mix-mood").value = p.mood || "";
  el("mix-medium").value = p.medium || "";
  el("mix-composition").value = p.composition || "";
  el("mix-ar").value = p.ar || "1:1";
  el("mix-no-terms").value = p.noTerms || "";
  el("mix-version").value = p.modelVersion || "6.1";
  renderMixerCategoryChips();
  showToast(`Loaded profile "${p.name}".`);
}

el("btn-add-custom-cat").addEventListener("click", async () => {
  const val = el("mix-custom-category").value.trim();
  if (!val) return;
  state.customCategories = [...new Set([...state.customCategories, val])];
  state.selectedMixCategories.add(val);
  await chrome.storage.local.set({ customCategories: state.customCategories });
  el("mix-custom-category").value = "";
  renderMixerCategoryChips();
  refreshCategoryFilterDropdown();
});

function renderMixerCategoryChips() {
  const box = el("mix-category-chips");
  box.replaceChildren();
  for (const cat of getAllCategories()) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = `pill${state.selectedMixCategories.has(cat) ? " active" : ""}`;
    btn.textContent = cat;
    btn.addEventListener("click", () => {
      if (state.selectedMixCategories.has(cat)) state.selectedMixCategories.delete(cat);
      else state.selectedMixCategories.add(cat);
      btn.classList.toggle("active");
    });
    box.appendChild(btn);
  }
}

function renderMixerView() {
  const profSel = el("mix-profile-select");
  const prevProf = profSel.value;
  profSel.replaceChildren();
  const noneOpt = document.createElement("option");
  noneOpt.value = "";
  noneOpt.textContent = "-- None (use checked assets below) --";
  profSel.appendChild(noneOpt);
  for (const p of state.profiles) {
    const o = document.createElement("option");
    o.value = p.id;
    o.textContent = p.name;
    profSel.appendChild(o);
  }
  profSel.value = prevProf;

  renderMixerCategoryChips();

  const picker = el("mix-asset-picker");
  picker.replaceChildren();
  for (const a of state.assets) {
    const label = document.createElement("label");
    label.className = "card-raised row";
    label.style.padding = "8px";
    label.style.cursor = "pointer";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "mix-asset-cb";
    cb.value = a.id;
    cb.checked = state.selectedAssetIds.has(a.id) || (state.selectedAssetIds.size === 0 && (a.rating || 0) >= 4);

    const info = document.createElement("div");
    info.innerHTML = "";
    const t = document.createElement("div");
    t.style.fontWeight = "600";
    t.textContent = a.title;
    const sub = document.createElement("div");
    sub.style.fontSize = "13px";
    sub.style.color = "var(--text-muted)";
    sub.textContent = `${BUCKET_LABELS[a.assetType] || a.assetType} ${a.srefCode ? `· --sref ${a.srefCode}` : ""} ${a.pCode ? `· --p ${a.pCode}` : ""}`;
    info.append(t, sub);
    label.append(cb, info);
    picker.appendChild(label);
  }
}

el("btn-generate-mix").addEventListener("click", () => {
  const mode = el("mix-mode").value;
  const chosenIds = new Set([...document.querySelectorAll(".mix-asset-cb:checked")].map((c) => c.value));
  const selectedAssets = state.assets.filter((a) => chosenIds.has(a.id));
  const lockedProfile = state.profiles.find((p) => p.id === el("mix-profile-select").value) || null;

  state.generatedHypotheses = generatePromptBatch({
    mode,
    subject: el("mix-subject").value,
    subjectsList: el("mix-subjects-multi").value.split("\n"),
    categories: [...state.selectedMixCategories],
    traits: {
      lighting: el("mix-lighting").value.trim(),
      paletteText: el("mix-palette").value.trim(),
      mood: el("mix-mood").value.trim(),
      medium: el("mix-medium").value.trim(),
      composition: el("mix-composition").value.trim()
    },
    modelVersion: el("mix-version").value.trim(),
    ar: el("mix-ar").value.trim(),
    raw: el("mix-raw").checked,
    draft: el("mix-draft").checked,
    seed: el("mix-seed").value.trim(),
    sv: el("mix-sv").value.trim(),
    noTerms: el("mix-no-terms").value.trim(),
    lockedProfile,
    selectedAssets,
    count: Number(el("mix-count").value || 13)
  });

  if (!state.generatedHypotheses.length) {
    showToast("Enter a subject (or 13 subjects in Multi-Subject mode) first.");
    return;
  }
  renderMixResults();
});

function renderMixResults() {
  const list = el("mix-results-list");
  list.replaceChildren();
  el("mix-results-title").textContent = `Generated Prompts (${state.generatedHypotheses.length})`;

  state.generatedHypotheses.forEach((h, idx) => {
    const card = document.createElement("div");
    card.className = "card-raised";
    const head = document.createElement("div");
    head.className = "row-between";
    head.style.marginBottom = "6px";
    const title = document.createElement("strong");
    title.textContent = `${idx + 1}. ${h.title}`;
    const strat = document.createElement("span");
    strat.className = "badge";
    strat.textContent = h.strategy;
    head.append(title, strat);

    const ta = document.createElement("textarea");
    ta.className = "textarea mono";
    ta.rows = 2;
    ta.value = h.prompt;
    ta.addEventListener("input", () => { h.prompt = ta.value; });

    const rat = document.createElement("div");
    rat.style.fontSize = "13px";
    rat.style.color = "var(--text-muted)";
    rat.style.marginTop = "4px";
    rat.textContent = h.rationale;

    card.append(head, ta, rat);
    const lint = validatePromptSyntax(h.prompt);
    if (lint.warnings.length) {
      const w = document.createElement("div");
      w.style.fontSize = "13px";
      w.style.color = "var(--pale-amber)";
      w.textContent = `⚠ ${lint.warnings.join(" ")}`;
      card.appendChild(w);
    }
    list.appendChild(card);
  });
}

el("btn-save-profile-from-mix").addEventListener("click", () => {
  const chosenIds = new Set([...document.querySelectorAll(".mix-asset-cb:checked")].map((c) => c.value));
  const selectedAssets = state.assets.filter((a) => chosenIds.has(a.id));
  openProfileModal({
    name: el("mix-set-name").value.trim() || "New Profile",
    srefCode: selectedAssets.map((a) => a.srefCode).filter(Boolean).join(" "),
    pCode: selectedAssets.map((a) => a.pCode).filter(Boolean).join(" "),
    sw: "150",
    categories: [...state.selectedMixCategories],
    ar: el("mix-ar").value.trim(),
    lighting: el("mix-lighting").value.trim(),
    paletteText: el("mix-palette").value.trim(),
    mood: el("mix-mood").value.trim(),
    medium: el("mix-medium").value.trim(),
    composition: el("mix-composition").value.trim(),
    noTerms: el("mix-no-terms").value.trim()
  });
});

async function saveMixSet(alsoQueue = false) {
  if (!state.generatedHypotheses.length) { showToast("Generate prompts first."); return; }
  const name = el("mix-set-name").value.trim() || `${el("mix-subject").value.trim().slice(0, 26) || "Prompt Set"} (${new Date().toLocaleDateString()})`;
  const saved = await saveVaultSet({
    name,
    categories: [...state.selectedMixCategories],
    profileId: el("mix-profile-select").value || "",
    prompts: state.generatedHypotheses
  });
  if (alsoQueue) {
    await enqueueVaultSets([saved], false);
    showToast(`Saved "${saved.name}" and loaded into Side Panel Queue!`);
  } else {
    showToast(`Saved "${saved.name}" to Prompt Vault.`);
  }
  await refreshAll();
}

el("btn-save-vault").addEventListener("click", () => saveMixSet(false));
el("btn-save-queue").addEventListener("click", () => saveMixSet(true));

// --- Prompt Vault & Quick-Paste ---
el("vault-search").addEventListener("input", renderVault);
el("btn-open-quickpaste").addEventListener("click", () => el("modal-quickpaste").classList.remove("hidden"));
el("btn-close-quickpaste").addEventListener("click", () => el("modal-quickpaste").classList.add("hidden"));

async function saveQuickPaste(alsoQueue) {
  const name = el("qp-name").value.trim() || `Quick Set (${new Date().toLocaleDateString()})`;
  const lines = el("qp-lines").value.split("\n").map((l) => l.trim()).filter(Boolean);
  if (!lines.length) { showToast("Paste at least one prompt."); return; }
  const prompts = lines.map((line, i) => ({
    id: crypto.randomUUID(),
    title: `Prompt ${String(i + 1).padStart(2, "0")}`,
    strategy: "Quick-Paste",
    prompt: line,
    referenceIds: []
  }));
  const saved = await saveVaultSet({ name, categories: [], prompts });
  if (alsoQueue) await enqueueVaultSets([saved], false);
  el("modal-quickpaste").classList.add("hidden");
  el("form-quickpaste").reset();
  showToast(alsoQueue ? `Queued "${saved.name}" (${prompts.length} prompts).` : `Saved "${saved.name}".`);
  await refreshAll();
}

el("form-quickpaste").addEventListener("submit", (e) => { e.preventDefault(); saveQuickPaste(true); });
el("btn-qp-save-only").addEventListener("click", () => saveQuickPaste(false));

function renderVault() {
  const list = el("vault-list");
  list.replaceChildren();
  const q = el("vault-search").value.toLowerCase();
  const sets = state.vaultSets.filter((s) => !q || s.name.toLowerCase().includes(q) || (s.categories || []).join(" ").toLowerCase().includes(q));

  if (!sets.length) {
    const empty = document.createElement("div");
    empty.className = "card";
    empty.textContent = "No collections in Prompt Vault yet. Use Style Mixer or '+ Quick-Paste Prompts'.";
    list.appendChild(empty);
    return;
  }

  for (const s of sets) {
    const card = document.createElement("div");
    card.className = "card row-between";
    card.style.flexWrap = "wrap";

    const left = document.createElement("label");
    left.className = "row";
    left.style.cursor = "pointer";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = state.selectedVaultIds.has(s.id);
    cb.addEventListener("change", () => {
      if (cb.checked) state.selectedVaultIds.add(s.id);
      else state.selectedVaultIds.delete(s.id);
    });
    const info = document.createElement("div");
    const name = document.createElement("div");
    name.style.fontWeight = "700";
    name.textContent = `${s.name} (${(s.prompts || []).length} prompts)`;
    const meta = document.createElement("div");
    meta.style.fontSize = "14px";
    meta.style.color = "var(--text-muted)";
    meta.textContent = `${(s.categories || []).join(", ") || "General"} · Updated ${new Date(s.updatedAt).toLocaleString()}`;
    info.append(name, meta);
    left.append(cb, info);

    const actions = document.createElement("div");
    actions.className = "row";
    const qBtn = document.createElement("button");
    qBtn.className = "btn btn-sm btn-primary";
    qBtn.textContent = "Start Queue";
    qBtn.addEventListener("click", async () => { await enqueueVaultSets([s], false); showToast(`Queued "${s.name}".`); await refreshAll(); });

    const repBtn = document.createElement("button");
    repBtn.className = "btn btn-sm";
    repBtn.textContent = "+13 Repeat";
    repBtn.addEventListener("click", async () => { await enqueueVaultSets([s], true); showToast(`Appended another ${s.prompts.length} prompts.`); await refreshAll(); });

    const delBtn = document.createElement("button");
    delBtn.className = "btn btn-sm btn-danger";
    delBtn.textContent = "Delete";
    delBtn.addEventListener("click", async () => { await deleteVaultSet(s.id); await refreshAll(); });

    actions.append(qBtn, repBtn, delBtn);
    card.append(left, actions);
    list.appendChild(card);
  }
}

el("btn-queue-selected").addEventListener("click", async () => {
  const chosen = state.vaultSets.filter((s) => state.selectedVaultIds.has(s.id));
  if (!chosen.length) { showToast("Select one or more sets first."); return; }
  await enqueueVaultSets(chosen, false);
  showToast(`Queued ${chosen.length} set(s).`);
  await refreshAll();
});

// --- Testing Queue View ---
el("btn-queue-repeat-13").addEventListener("click", async () => {
  const items = state.queueState.items || [];
  if (!items.length) return;
  const fresh = items.map((it) => ({ ...it, id: crypto.randomUUID(), status: "pending", copiedAt: null, submittedAt: null }));
  await saveQueueState({ ...state.queueState, items: fresh, cursor: 0, status: "active" });
  showToast(`Reset & loaded another ${fresh.length} prompts.`);
  await refreshAll();
});

el("btn-clear-queue").addEventListener("click", async () => {
  await saveQueueState({ id: "active", setIds: [], setNames: [], items: [], cursor: 0, status: "idle", autoLoadNext: false });
  showToast("Queue cleared.");
  await refreshAll();
});

function renderQueueView() {
  const q = state.queueState;
  const items = q.items || [];
  const submitted = items.filter((i) => i.status === "submitted" || i.status === "evaluated").length;
  el("queue-summary").textContent = items.length
    ? `Active: ${(q.setNames || []).join(" + ")} · ${submitted} / ${items.length} submitted`
    : "Queue is empty. Start a set from Prompt Vault or Style Mixer.";

  const list = el("queue-items-list");
  list.replaceChildren();
  items.forEach((item, idx) => {
    const row = document.createElement("div");
    row.className = "card row-between";
    const left = document.createElement("div");
    left.style.flex = "1";
    const top = document.createElement("div");
    top.className = "row";
    const num = document.createElement("strong");
    num.textContent = `#${idx + 1} · ${item.title}`;
    const badge = document.createElement("span");
    badge.className = `badge badge-status-${item.status}`;
    badge.textContent = item.status;
    top.append(num, badge);
    const code = document.createElement("div");
    code.className = "mono";
    code.style.color = "var(--text-muted)";
    code.style.marginTop = "4px";
    code.textContent = item.promptSnapshot;
    left.append(top, code);

    row.draggable = true;
    row.style.cursor = "grab";
    row.addEventListener("dragstart", (ev) => {
      ev.dataTransfer.setData("text/plain", item.promptSnapshot || "");
      ev.dataTransfer.effectAllowed = "copy";
    });
    row.addEventListener("dragend", async () => {
      if (item.status === "pending") {
        item.status = "dragged";
        await saveQueueState(q);
      }
    });

    const qActions = document.createElement("div");
    qActions.className = "row";
    const copyBtn = document.createElement("button");
    copyBtn.className = "btn btn-sm";
    copyBtn.textContent = "Copy";
    copyBtn.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(item.promptSnapshot);
        if (item.status === "pending") item.status = "copied";
        await saveQueueState(q);
        showToast(`Copied #${idx + 1} — paste into Midjourney.`);
      } catch {
        showToast("Clipboard blocked — drag the card or long-press to copy.");
      }
    });
    const subBtn = document.createElement("button");
    subBtn.className = "btn btn-sm btn-primary";
    subBtn.textContent = item.status === "submitted" ? "Submitted ✓" : "Submitted";
    subBtn.addEventListener("click", async () => {
      item.status = "submitted";
      item.submittedAt = Date.now();
      await saveQueueState(q);
      const allDone = q.items.every((i) => ["submitted", "evaluated", "skipped"].includes(i.status));
      if (allDone && el("tablet-autoload-next")?.checked) {
        const currentIds = new Set(q.setIds || []);
        const nextSet = state.vaultSets.find((s) => !currentIds.has(s.id));
        if (nextSet) {
          await enqueueVaultSets([nextSet], false);
          showToast(`Auto-loaded next set: "${nextSet.name}"`);
        }
      }
      await refreshAll();
    });
    qActions.append(copyBtn, subBtn);
    row.append(left, qActions);
    list.appendChild(row);
  });
}

// --- Results & Winners ---
el("winners-blind-mode").addEventListener("change", (e) => { state.blindMode = e.target.checked; renderWinnersView(); });

el("btn-log-result").addEventListener("click", () => {
  const sel = el("res-queue-item");
  sel.replaceChildren();
  const items = state.queueState.items || [];
  if (!items.length) {
    const opt = document.createElement("option");
    opt.value = "";
    opt.textContent = "Unlinked / Manual Prompt";
    sel.appendChild(opt);
  } else {
    items.forEach((it, idx) => {
      const opt = document.createElement("option");
      opt.value = it.id;
      opt.textContent = `#${idx + 1} · ${it.title} (${it.setName})`;
      sel.appendChild(opt);
    });
  }
  el("modal-result").classList.remove("hidden");
});
el("btn-close-result-modal").addEventListener("click", () => el("modal-result").classList.add("hidden"));

el("form-result").addEventListener("submit", async (e) => {
  e.preventDefault();
  const file = el("res-image-file").files?.[0];
  let blobId = "";
  if (file) {
    const res = await saveImageFileAsBlob(file);
    blobId = res.blobId;
  }
  const qItemId = el("res-queue-item").value;
  const qItem = (state.queueState.items || []).find((i) => i.id === qItemId);
  const readinessTags = [...document.querySelectorAll("#res-readiness-chips input:checked")].map((c) => c.value);

  await saveResult({
    queueItemId: qItemId,
    setName: qItem?.setName || "Manual",
    promptSnapshot: qItem?.promptSnapshot || "",
    referenceIds: qItem?.referenceIds || [],
    blobId,
    scores: {
      aesthetic: Number(el("res-aesthetic").value),
      adherence: Number(el("res-adherence").value),
      productReady: Number(el("res-product").value),
      repeatability: Number(el("res-repeat").value)
    },
    readinessTags,
    keep: el("res-keep").checked,
    notes: el("res-notes").value
  });

  if (qItem) {
    qItem.status = "evaluated";
    await saveQueueState(state.queueState);
  }
  el("modal-result").classList.add("hidden");
  el("form-result").reset();
  showToast("Result logged.");
  await refreshAll();
});

function renderWinnersView() {
  const board = el("winners-leaderboard");
  board.replaceChildren();
  const grid = el("results-grid");
  grid.replaceChildren();

  const stats = new Map();
  for (const r of state.results) {
    for (const refId of r.referenceIds || []) {
      const cur = stats.get(refId) || { kept: 0, total: 0 };
      cur.total += 1;
      if (r.keep) cur.kept += 1;
      stats.set(refId, cur);
    }
  }

  if (!stats.size) {
    board.textContent = "Log evaluated results linked to your queued prompts to see proven win rates.";
  } else {
    const rows = [...stats.entries()]
      .map(([refId, s]) => ({ asset: state.assets.find((a) => a.id === refId), ...s }))
      .filter((x) => x.asset)
      .sort((a, b) => b.kept / b.total - a.kept / a.total || b.total - a.total);
    for (const row of rows) {
      const pct = Math.round((row.kept / row.total) * 100);
      const item = document.createElement("div");
      item.className = "row-between";
      item.style.padding = "8px 0";
      item.style.borderBottom = "1px solid var(--border)";
      const left = document.createElement("span");
      left.textContent = state.blindMode ? "Hidden Style (Blind Mode)" : `${row.asset.title} (${BUCKET_LABELS[row.asset.assetType] || row.asset.assetType})`;
      const right = document.createElement("strong");
      right.style.color = "var(--pale-mint)";
      right.textContent = `${row.kept} / ${row.total} kept (${pct}%)${row.total < 3 ? " · small sample" : ""}`;
      item.append(left, right);
      board.appendChild(item);
    }
  }

  for (const r of state.results) {
    const card = document.createElement("div");
    card.className = "asset-card";
    const blob = r.blobId ? state.blobs.get(r.blobId) : null;
    if (blob?.thumbUrl) {
      const img = document.createElement("img");
      img.className = "asset-thumb";
      img.src = blob.thumbUrl;
      card.appendChild(img);
    }
    const body = document.createElement("div");
    body.className = "asset-body";
    const status = document.createElement("span");
    status.className = `badge ${r.keep ? "badge-status-submitted" : "badge-status-skipped"}`;
    status.textContent = r.keep ? "KEEP · Winner" : "DISCARD";
    const meta = document.createElement("div");
    meta.style.fontSize = "14px";
    meta.textContent = `Aesthetic ${r.scores?.aesthetic}/5 · Product ${r.scores?.productReady}/5`;

    const promptText = state.blindMode
      ? "(Codes hidden in Blind Mode)"
      : (r.notes || r.promptSnapshot?.slice(0, 90) || "");
    const notes = document.createElement("div");
    notes.style.fontSize = "13px";
    notes.style.color = "var(--text-muted)";
    notes.textContent = promptText;

    if (r.readinessTags?.length) {
      const tl = document.createElement("div");
      tl.className = "tag-list";
      for (const t of r.readinessTags) {
        const sp = document.createElement("span");
        sp.className = "tag";
        sp.textContent = t;
        tl.appendChild(sp);
      }
      body.append(status, meta, tl, notes);
    } else {
      body.append(status, meta, notes);
    }

    const del = document.createElement("button");
    del.className = "btn btn-sm btn-danger";
    del.style.marginTop = "auto";
    del.textContent = "Delete";
    del.addEventListener("click", async () => { await deleteResult(r.id); await refreshAll(); });
    body.appendChild(del);
    card.appendChild(body);
    grid.appendChild(card);
  }
}

// --- Gemini Boost (Zero-API Round-Trip) ---
el("btn-open-gemini").addEventListener("click", () => el("modal-gemini").classList.remove("hidden"));
el("btn-close-gemini").addEventListener("click", () => el("modal-gemini").classList.add("hidden"));

el("btn-copy-gemini-digest").addEventListener("click", async () => {
  const text = buildGeminiDigestPrompt({ assets: state.assets, profiles: state.profiles, results: state.results });
  await navigator.clipboard.writeText(text);
  showToast("DB Digest copied! Paste it into Gemini.");
});

el("btn-download-contact-sheet").addEventListener("click", async () => {
  const dataUrl = await generateContactSheetPng(state.results, state.blobs);
  if (!dataUrl) {
    showToast("Log at least one Keep/Discard result with an image first.");
    return;
  }
  const a = document.createElement("a");
  a.href = dataUrl;
  a.download = `stylepilot-contact-sheet-${new Date().toISOString().slice(0, 10)}.png`;
  a.click();
  showToast("Contact Sheet PNG downloaded!");
});

el("btn-apply-gemini-direction").addEventListener("click", async () => {
  try {
    const dir = parseGeminiDirection(el("gemini-direction-input").value);
    await saveProfile({
      name: dir.profileName,
      categories: dir.categories,
      lighting: dir.traits.lighting || "",
      paletteText: dir.traits.paletteText || "",
      mood: dir.traits.mood || "",
      medium: dir.traits.medium || "",
      composition: dir.traits.composition || "",
      srefCode: dir.recommendedSref,
      pCode: dir.recommendedP,
      noTerms: dir.noTerms
    });
    if (dir.prompts.length) {
      const saved = await saveVaultSet({
        name: `${dir.profileName} (Gemini)`,
        categories: dir.categories,
        prompts: dir.prompts.map((p, i) => ({
          id: crypto.randomUUID(),
          title: `Gemini ${String(i + 1).padStart(2, "0")}`,
          strategy: "Gemini Direction",
          prompt: p,
          referenceIds: []
        }))
      });
      await enqueueVaultSets([saved], false);
    }
    el("modal-gemini").classList.add("hidden");
    el("gemini-direction-input").value = "";
    showToast(`Applied "${dir.profileName}"${dir.prompts.length ? ` & queued ${dir.prompts.length} prompts` : ""}!`);
    await refreshAll();
  } catch (err) {
    showToast(`Could not parse direction: ${err.message}`);
  }
});

// --- Backup & Restore ---
el("btn-open-backup").addEventListener("click", () => el("modal-backup").classList.remove("hidden"));
el("btn-close-backup").addEventListener("click", () => el("modal-backup").classList.add("hidden"));

el("btn-export-json").addEventListener("click", async () => {
  const data = await exportFullBackup();
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `stylepilot-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  URL.revokeObjectURL(url);
  showToast("Full JSON backup downloaded.");
});

async function handleRestore(mode) {
  const file = el("backup-file-input").files?.[0];
  if (!file) { showToast("Choose a JSON backup file first."); return; }
  try {
    const parsed = JSON.parse(await file.text());
    await importFullBackup(parsed, mode);
    el("modal-backup").classList.add("hidden");
    showToast(`Backup restored (${mode}).`);
    await refreshAll();
  } catch (err) {
    showToast(`Restore failed: ${err.message}`);
  }
}
el("btn-import-merge").addEventListener("click", () => handleRestore("merge"));
el("btn-import-replace").addEventListener("click", () => handleRestore("replace"));

onSync(() => refreshAll());
chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "QUICK_CAPTURE_ADDED") renderQuickCaptures();
});

populateTraitDatalists();
refreshAll();


// --- Google Drive Sync ---
el("btn-open-drive-sync").addEventListener("click", async () => {
  const cfg = await getDriveConfig();
  el("drive-client-id").value = cfg.clientId || "";
  el("drive-redirect-uri").textContent = getExpectedRedirectUri();
  el("drive-last-sync").textContent = cfg.lastSyncAt ? `Last synced: ${new Date(cfg.lastSyncAt).toLocaleString()}` : "Last synced: Never";
  el("modal-drive-sync").classList.remove("hidden");
});
el("btn-close-drive-sync").addEventListener("click", () => el("modal-drive-sync").classList.add("hidden"));

async function executeDriveSync(mode) {
  const clientId = el("drive-client-id").value.trim();
  if (!clientId) { showToast("Enter your Google OAuth Client ID first."); return; }
  await saveDriveConfig({ clientId });
  try {
    showToast("Signing in with Google...");
    const token = await authenticateGoogleDrive(clientId);
    showToast("Syncing with Google Drive...");
    const res = await runGoogleDriveSync({ token, mode, exportFullBackup, importFullBackup });
    el("drive-last-sync").textContent = `Last synced: ${new Date().toLocaleString()}`;
    showToast(`Drive sync (${res.action}): ${res.counts.assets} assets, ${res.counts.vaultSets} sets.`);
    await refreshAll();
  } catch (err) {
    showToast(`Drive sync failed: ${err.message}`);
  }
}

el("btn-drive-merge").addEventListener("click", () => executeDriveSync("merge"));
el("btn-drive-push").addEventListener("click", () => executeDriveSync("push"));
el("btn-drive-pull").addEventListener("click", () => executeDriveSync("pull"));


// --- Scan Open Midjourney Tabs ---
let lastScannedTabs = [];

el("btn-scan-tabs").addEventListener("click", async () => {
  const ok = await ensureMidjourneyTabPermission();
  if (!ok) { showToast("Midjourney tab permission is needed to scan open tabs."); return; }

  lastScannedTabs = await scanOpenMidjourneyTabs(state.assets);
  const list = el("tab-scan-list");
  list.replaceChildren();

  if (!lastScannedTabs.length) {
    list.textContent = "No open Midjourney tabs found. Open one or more Explore, Style, Personalization, or Moodboard tabs first.";
    el("tab-scan-summary").textContent = "0 tabs found";
    el("modal-tab-scan").classList.remove("hidden");
    return;
  }

  let newCount = 0;
  lastScannedTabs.forEach((item, idx) => {
    const isDup = Boolean(item.duplicateOf);
    if (!isDup) newCount++;

    const row = document.createElement("div");
    row.className = "card-raised row-between";
    row.style.gap = "12px";

    const left = document.createElement("label");
    left.className = "row";
    left.style.flex = "1";
    left.style.cursor = "pointer";

    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.className = "tab-scan-cb";
    cb.dataset.index = String(idx);
    cb.checked = !isDup;

    const info = document.createElement("div");
    const title = document.createElement("div");
    title.style.fontWeight = "600";
    title.textContent = item.title;

    const meta = document.createElement("div");
    meta.style.fontSize = "13px";
    meta.style.color = "var(--text-muted)";
    meta.textContent = [
      item.srefCode ? `--sref ${item.srefCode}` : "",
      item.pCode ? `--p ${item.pCode}` : "",
      `${item.imageUrls.length} image(s)`,
      item.promptText ? item.promptText.slice(0, 70) : ""
    ].filter(Boolean).join(" · ");

    info.append(title, meta);
    left.append(cb, info);

    const right = document.createElement("div");
    right.className = "row";
    if (isDup) {
      const dupBadge = document.createElement("span");
      dupBadge.className = "badge badge-status-skipped";
      dupBadge.textContent = item.duplicateReason;
      right.appendChild(dupBadge);
    }

    const bucketSel = document.createElement("select");
    bucketSel.className = "select";
    bucketSel.style.width = "175px";
    for (const [val, label] of Object.entries(BUCKET_LABELS)) {
      const opt = document.createElement("option");
      opt.value = val;
      opt.textContent = label;
      if (val === item.suggestedType) opt.selected = true;
      bucketSel.appendChild(opt);
    }
    bucketSel.addEventListener("change", () => { item.suggestedType = bucketSel.value; });
    right.appendChild(bucketSel);

    row.append(left, right);
    list.appendChild(row);
  });

  el("tab-scan-summary").textContent = `${lastScannedTabs.length} tab(s) scanned · ${newCount} new`;
  el("modal-tab-scan").classList.remove("hidden");
});

el("btn-close-tab-scan").addEventListener("click", () => el("modal-tab-scan").classList.add("hidden"));

el("btn-import-scanned").addEventListener("click", async () => {
  const chosen = [...document.querySelectorAll(".tab-scan-cb:checked")]
    .map((cb) => lastScannedTabs[Number(cb.dataset.index)])
    .filter(Boolean);
  if (!chosen.length) { showToast("Select at least one tab to import."); return; }

  showToast(`Importing ${chosen.length} tab(s)...`);
  const res = await importScannedItems(chosen);
  el("modal-tab-scan").classList.add("hidden");
  showToast(`Imported ${res.imported} new, updated ${res.updatedCollages} collage(s), skipped ${res.skippedDupes} duplicate(s).`);
  await refreshAll();
});

