// Zero-dependency interactive 2D molecule editor (pure ES module, 0 npm).
// Backed by `solvmate-web` (WebAssembly C-ABI over `solvmate-sketcher` & `solvmate-chem`).

const WASM_URL = "./solvmate_web.wasm";

const CPK_COLORS = {
  bond: "#1e293b",
  C: "#1e293b",
  N: "#2563eb",
  O: "#dc2626",
  S: "#b45309",
  P: "#ea580c",
  hal: "#15803d",
  other: "#7c3aed",
  hover: "rgba(14, 165, 233, 0.24)",
  sel: "rgba(15, 118, 110, 0.26)",
  ghost: "rgba(15, 118, 110, 0.50)",
};

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8");

let wasm = null;
let sketcherState = null;

// Viewport transform (world -> CSS pixels)
const view = {
  ox: 0,
  oy: 0,
  scale: 1.0,
  panning: false,
  panStartX: 0,
  panStartY: 0,
  panOrigOx: 0,
  panOrigOy: 0,
};

// --- DOM refs ---
const el = {
  statusPill: document.getElementById("status-pill"),
  editorError: document.getElementById("editor-error"),
  canvas: document.getElementById("sketcher-canvas"),
  zoomIndicator: document.getElementById("zoom-indicator"),
  smilesInput: document.getElementById("smiles-input"),
  btnLoadSmiles: document.getElementById("btn-load-smiles"),
  btnCopySmiles: document.getElementById("btn-copy-smiles"),
  btnUndo: document.getElementById("btn-undo"),
  btnRedo: document.getElementById("btn-redo"),
  btnFit: document.getElementById("btn-fit"),
  btnClear: document.getElementById("btn-clear"),
  btnMolfile: document.getElementById("btn-molfile"),
  propFormula: document.getElementById("prop-formula"),
  propMw: document.getElementById("prop-mw"),
  propAtoms: document.getElementById("prop-atoms"),
  propHb: document.getElementById("prop-hb"),
  molfileModal: document.getElementById("molfile-modal"),
  molfileError: document.getElementById("molfile-error"),
  molfileText: document.getElementById("molfile-text"),
  btnModalClose: document.getElementById("btn-modal-close"),
  btnMolfileCopy: document.getElementById("btn-molfile-copy"),
  btnMolfileLoad: document.getElementById("btn-molfile-load"),
};

const ctx = el.canvas.getContext("2d");

// --- WASM helpers ---
function readWasmOutput() {
  const ptr = wasm.solvmate_output_ptr() >>> 0;
  const len = wasm.solvmate_output_len() >>> 0;
  return decoder.decode(new Uint8Array(wasm.memory.buffer, ptr, len));
}

function callWithUtf8(str, fn) {
  const bytes = encoder.encode(str || "");
  const len = bytes.byteLength;
  const ptr = len > 0 ? wasm.solvmate_alloc(len) >>> 0 : 0;
  if (len > 0 && ptr === 0) {
    throw new Error(`WASM allocation failed (${len} bytes)`);
  }
  try {
    if (len > 0) {
      new Uint8Array(wasm.memory.buffer, ptr, len).set(bytes);
    }
    fn(ptr, len);
    return readWasmOutput();
  } finally {
    if (ptr !== 0 && len > 0) {
      wasm.solvmate_dealloc(ptr, len);
    }
  }
}

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function setStatus(kind, text) {
  el.statusPill.className = `pill ${kind}`;
  el.statusPill.innerHTML = `<span class="dot"></span><span>${escapeHtml(text)}</span>`;
}

function showError(msg) {
  if (!msg) {
    el.editorError.style.display = "none";
    el.editorError.textContent = "";
  } else {
    el.editorError.style.display = "block";
    el.editorError.textContent = msg;
  }
}

// --- Coordinate Transforms & Canvas Rendering ---
function resizeCanvas() {
  const rect = el.canvas.getBoundingClientRect();
  if (rect.width < 10 || rect.height < 10) return;
  const dpr = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(rect.width));
  const h = Math.max(1, Math.round(rect.height));
  const pw = Math.max(1, Math.round(w * dpr));
  const ph = Math.max(1, Math.round(h * dpr));
  if (el.canvas.width !== pw || el.canvas.height !== ph) {
    el.canvas.width = pw;
    el.canvas.height = ph;
    if (view.ox === 0 && view.oy === 0) {
      view.ox = w / 2;
      view.oy = h / 2;
    }
  }
  drawSketcher();
}

function screenToWorld(clientX, clientY) {
  const rect = el.canvas.getBoundingClientRect();
  const sx = clientX - rect.left;
  const sy = clientY - rect.top;
  return {
    x: (sx - view.ox) / view.scale,
    y: (sy - view.oy) / view.scale,
  };
}

function fitViewToMolecule() {
  const rect = el.canvas.getBoundingClientRect();
  const w = rect.width || 640;
  const h = rect.height || 440;
  if (!sketcherState || !sketcherState.bounds) {
    view.ox = w / 2;
    view.oy = h / 2;
    view.scale = 1.0;
  } else {
    const [minX, minY, maxX, maxY] = sketcherState.bounds;
    const molW = Math.max(80, maxX - minX + 90);
    const molH = Math.max(80, maxY - minY + 90);
    const scale = Math.min(1.45, Math.max(0.45, Math.min(w / molW, h / molH)));
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    view.scale = scale;
    view.ox = w / 2 - cx * scale;
    view.oy = h / 2 - cy * scale;
  }
  el.zoomIndicator.textContent = `${Math.round(view.scale * 100)}%`;
  drawSketcher();
}

function drawSketcher() {
  if (!sketcherState) return;
  const dpr = window.devicePixelRatio || 1;
  const w = el.canvas.width / dpr;
  const h = el.canvas.height / dpr;

  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);

  ctx.translate(view.ox, view.oy);
  ctx.scale(view.scale, view.scale);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  for (const cmd of sketcherState.cmds) {
    if (cmd.t === "line") {
      ctx.beginPath();
      ctx.moveTo(cmd.x1, cmd.y1);
      ctx.lineTo(cmd.x2, cmd.y2);
      ctx.strokeStyle = CPK_COLORS[cmd.c] || CPK_COLORS.bond;
      ctx.lineWidth = cmd.w;
      ctx.stroke();
    } else if (cmd.t === "wedge") {
      const dx = cmd.x2 - cmd.x1;
      const dy = cmd.y2 - cmd.y1;
      const len = Math.hypot(dx, dy) || 1;
      const nx = (-dy / len) * cmd.hw;
      const ny = (dx / len) * cmd.hw;
      ctx.beginPath();
      ctx.moveTo(cmd.x1, cmd.y1);
      ctx.lineTo(cmd.x2 + nx, cmd.y2 + ny);
      ctx.lineTo(cmd.x2 - nx, cmd.y2 - ny);
      ctx.closePath();
      ctx.fillStyle = CPK_COLORS[cmd.c] || CPK_COLORS.bond;
      ctx.fill();
    } else if (cmd.t === "hash") {
      const dx = cmd.x2 - cmd.x1;
      const dy = cmd.y2 - cmd.y1;
      const len = Math.hypot(dx, dy) || 1;
      const nx = -dy / len;
      const ny = dx / len;
      const steps = Math.max(2, cmd.steps || 6);
      ctx.strokeStyle = CPK_COLORS[cmd.c] || CPK_COLORS.bond;
      ctx.lineWidth = 1.4;
      for (let i = 1; i <= steps; i++) {
        const t = i / steps;
        const cx = cmd.x1 + dx * t;
        const cy = cmd.y1 + dy * t;
        const hw = cmd.hw * t;
        ctx.beginPath();
        ctx.moveTo(cx - nx * hw, cy - ny * hw);
        ctx.lineTo(cx + nx * hw, cy + ny * hw);
        ctx.stroke();
      }
    } else if (cmd.t === "circle") {
      ctx.beginPath();
      ctx.arc(cmd.cx, cmd.cy, cmd.r, 0, Math.PI * 2);
      if (cmd.fill) {
        ctx.fillStyle = CPK_COLORS[cmd.fill] || CPK_COLORS.hover;
        ctx.fill();
      }
      if (cmd.stroke) {
        ctx.strokeStyle = CPK_COLORS[cmd.stroke] || CPK_COLORS.bond;
        ctx.lineWidth = cmd.w || 1.5;
        ctx.stroke();
      }
    } else if (cmd.t === "rect") {
      if (cmd.fill) {
        ctx.fillStyle = CPK_COLORS[cmd.fill] || CPK_COLORS.sel;
        ctx.fillRect(cmd.x, cmd.y, cmd.w, cmd.h);
      }
      if (cmd.stroke) {
        ctx.strokeStyle = CPK_COLORS[cmd.stroke] || CPK_COLORS.bond;
        ctx.lineWidth = cmd.lw || 1.2;
        ctx.setLineDash([4, 3]);
        ctx.strokeRect(cmd.x, cmd.y, cmd.w, cmd.h);
        ctx.setLineDash([]);
      }
    } else if (cmd.t === "text") {
      ctx.font = `600 ${cmd.size}px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif`;
      ctx.textAlign = cmd.align || "center";
      ctx.textBaseline = "middle";
      ctx.fillStyle = CPK_COLORS[cmd.c] || CPK_COLORS.C;
      ctx.fillText(cmd.text, cmd.x, cmd.y);
    }
  }
  ctx.restore();
}

function applySketcherState(jsonStr, { syncSmiles = true, fit = false } = {}) {
  const next = JSON.parse(jsonStr);
  sketcherState = next;
  el.btnUndo.disabled = !next.can_undo;
  el.btnRedo.disabled = !next.can_redo;
  el.propFormula.textContent = next.formula || "—";
  el.propMw.textContent = next.mw > 0 ? `${next.mw.toFixed(2)} g/mol` : "—";
  el.propAtoms.textContent = String(next.heavy_atoms);
  el.propHb.textContent = `${next.hbd} / ${next.hba}`;
  // Preserve user-typed SMILES on load error so typos are not wiped.
  if (syncSmiles && !next.error && document.activeElement !== el.smilesInput) {
    el.smilesInput.value = next.smiles || "";
  }
  if (next.error) {
    showError(next.error);
  }
  if (fit && !next.error) {
    fitViewToMolecule();
  } else {
    drawSketcher();
  }
  return next;
}

// --- Event Wiring ---
function wireEvents() {
  window.addEventListener("resize", resizeCanvas);

  // Tool selection buttons
  document.querySelectorAll("[data-tool]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (!wasm) return;
      document.querySelectorAll("[data-tool]").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const [kind, param] = btn.dataset.tool.split(":").map(Number);
      wasm.sketcher_set_tool(kind, param);
      applySketcherState(readWasmOutput(), { syncSmiles: false });
      el.canvas.focus();
    });
  });

  // Canvas pointer events
  el.canvas.addEventListener("pointerdown", (ev) => {
    if (!wasm) return;
    if (ev.button !== 0 && ev.button !== 1) return;
    el.canvas.focus();
    try {
      el.canvas.setPointerCapture(ev.pointerId);
    } catch {
      // Ignore synthetic events without an active pointer
    }
    if (ev.button === 1 || (ev.button === 0 && ev.altKey)) {
      view.panning = true;
      view.panStartX = ev.clientX;
      view.panStartY = ev.clientY;
      view.panOrigOx = view.ox;
      view.panOrigOy = view.oy;
      el.canvas.style.cursor = "grabbing";
      return;
    }
    const p = screenToWorld(ev.clientX, ev.clientY);
    wasm.sketcher_pointer_down(p.x, p.y, ev.shiftKey ? 1 : 0);
    applySketcherState(readWasmOutput());
  });

  el.canvas.addEventListener("pointermove", (ev) => {
    if (!wasm) return;
    if (view.panning) {
      view.ox = view.panOrigOx + (ev.clientX - view.panStartX);
      view.oy = view.panOrigOy + (ev.clientY - view.panStartY);
      drawSketcher();
      return;
    }
    const p = screenToWorld(ev.clientX, ev.clientY);
    wasm.sketcher_pointer_move(p.x, p.y);
    applySketcherState(readWasmOutput(), { syncSmiles: false });
  });

  const endPointerInteraction = (ev, { cancelled = false } = {}) => {
    if (!wasm) return;
    if (ev?.pointerId != null && el.canvas.hasPointerCapture?.(ev.pointerId)) {
      try {
        el.canvas.releasePointerCapture(ev.pointerId);
      } catch {
        // Ignore
      }
    }
    if (view.panning) {
      view.panning = false;
      el.canvas.style.cursor = "crosshair";
      return;
    }
    if (!cancelled && ev && ev.button !== 0) return;
    if (cancelled) {
      wasm.sketcher_key_down(3, 0, 0); // Escape cancels active drag/selection cleanly
      applySketcherState(readWasmOutput(), { syncSmiles: false });
      return;
    }
    const p = screenToWorld(ev.clientX, ev.clientY);
    wasm.sketcher_pointer_up(p.x, p.y);
    applySketcherState(readWasmOutput());
  };

  el.canvas.addEventListener("pointerup", (ev) => endPointerInteraction(ev));
  el.canvas.addEventListener("pointercancel", (ev) => endPointerInteraction(ev, { cancelled: true }));
  el.canvas.addEventListener("lostpointercapture", () => {
    if (view.panning) {
      view.panning = false;
      el.canvas.style.cursor = "crosshair";
    }
  });

  el.canvas.addEventListener("pointerleave", () => {
    if (!wasm || view.panning) return;
    wasm.sketcher_pointer_move(-1e6, -1e6);
    applySketcherState(readWasmOutput(), { syncSmiles: false });
  });

  el.canvas.addEventListener(
    "wheel",
    (ev) => {
      ev.preventDefault();
      const rect = el.canvas.getBoundingClientRect();
      const mx = ev.clientX - rect.left;
      const my = ev.clientY - rect.top;
      const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
      const nextScale = Math.min(3.0, Math.max(0.35, view.scale * factor));
      const ratio = nextScale / view.scale;
      view.ox = mx - (mx - view.ox) * ratio;
      view.oy = my - (my - view.oy) * ratio;
      view.scale = nextScale;
      el.zoomIndicator.textContent = `${Math.round(view.scale * 100)}%`;
      drawSketcher();
    },
    { passive: false }
  );

  // Keyboard shortcuts when canvas is focused
  el.canvas.addEventListener("keydown", (ev) => {
    if (!wasm || ev.altKey) return;
    const ctrl = ev.ctrlKey || ev.metaKey;
    if (ctrl) {
      // Only intercept Undo/Redo; let browser shortcuts (Cmd/Ctrl+R, L, F, C, V, W, T) pass through.
      const lower = ev.key.toLowerCase();
      if (lower !== "z" && lower !== "y") return;
    }
    let code = 0;
    if (ev.key === "Delete") code = 1;
    else if (ev.key === "Backspace") code = 2;
    else if (ev.key === "Escape") code = 3;
    else if (ev.key.length === 1) code = ev.key.codePointAt(0);
    if (code === 0) return;

    ev.preventDefault();
    wasm.sketcher_key_down(code, ctrl ? 1 : 0, ev.shiftKey ? 1 : 0);
    applySketcherState(readWasmOutput());
  });

  // Top sketcher buttons
  el.btnUndo.addEventListener("click", () => {
    if (!wasm) return;
    wasm.sketcher_undo();
    applySketcherState(readWasmOutput());
  });
  el.btnRedo.addEventListener("click", () => {
    if (!wasm) return;
    wasm.sketcher_redo();
    applySketcherState(readWasmOutput());
  });
  el.btnClear.addEventListener("click", () => {
    if (!wasm) return;
    wasm.sketcher_clear();
    applySketcherState(readWasmOutput());
  });
  el.btnFit.addEventListener("click", fitViewToMolecule);

  // SMILES bar
  const loadSmilesFromInput = () => {
    if (!wasm) return;
    showError(null);
    const out = callWithUtf8(el.smilesInput.value, (p, l) => wasm.sketcher_load_smiles(p, l));
    applySketcherState(out, { syncSmiles: true, fit: true });
  };
  el.btnLoadSmiles.addEventListener("click", loadSmilesFromInput);
  el.smilesInput.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      loadSmilesFromInput();
    }
  });
  el.btnCopySmiles.addEventListener("click", () => {
    const smi = el.smilesInput.value;
    if (smi && navigator.clipboard) {
      navigator.clipboard.writeText(smi).catch(() => {});
      el.btnCopySmiles.textContent = "Copied";
      setTimeout(() => (el.btnCopySmiles.textContent = "Copy"), 1000);
    }
  });

  // Molfile V2000 modal
  const setMolfileError = (msg) => {
    if (!msg) {
      el.molfileError.style.display = "none";
      el.molfileError.textContent = "";
    } else {
      el.molfileError.style.display = "block";
      el.molfileError.textContent = msg;
    }
  };
  const closeMolfileModal = () => {
    el.molfileModal.classList.remove("open");
    setMolfileError(null);
  };
  el.btnMolfile.addEventListener("click", () => {
    if (!wasm) return;
    setMolfileError(null);
    wasm.sketcher_export_molfile();
    el.molfileText.value = readWasmOutput();
    el.molfileModal.classList.add("open");
    el.molfileText.focus();
  });
  el.btnModalClose.addEventListener("click", closeMolfileModal);
  el.molfileModal.addEventListener("click", (ev) => {
    if (ev.target === el.molfileModal) closeMolfileModal();
  });
  window.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && el.molfileModal.classList.contains("open")) {
      closeMolfileModal();
    }
  });
  el.btnMolfileCopy.addEventListener("click", () => {
    if (navigator.clipboard) {
      navigator.clipboard.writeText(el.molfileText.value).catch(() => {});
      el.btnMolfileCopy.textContent = "Copied ✓";
      setTimeout(() => (el.btnMolfileCopy.textContent = "Copy V2000"), 1000);
    }
  });
  el.btnMolfileLoad.addEventListener("click", () => {
    if (!wasm) return;
    setMolfileError(null);
    const out = callWithUtf8(el.molfileText.value, (p, l) => wasm.sketcher_load_molfile(p, l));
    const parsed = JSON.parse(out);
    if (parsed.error) {
      setMolfileError(parsed.error);
      return;
    }
    applySketcherState(out, { syncSmiles: true, fit: true });
    closeMolfileModal();
  });
}

// --- Boot ---
async function boot() {
  wireEvents();

  try {
    const wasmHref = new URL(WASM_URL, import.meta.url).href;
    const resp = await fetch(wasmHref);
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} loading ${WASM_URL}`);
    }
    const bytes = await resp.arrayBuffer();
    const { instance } = await WebAssembly.instantiate(bytes, {});
    wasm = instance.exports;

    const vPtr = wasm.solvmate_version_ptr() >>> 0;
    const vLen = wasm.solvmate_version_len() >>> 0;
    const version = decoder.decode(new Uint8Array(wasm.memory.buffer, vPtr, vLen));

    resizeCanvas();
    wasm.sketcher_state();
    applySketcherState(readWasmOutput(), { syncSmiles: true, fit: true });
    setStatus("ok", `v${version} · Ready`);
  } catch (err) {
    setStatus("err", `Boot failed: ${err.message}`);
    showError(err.message);
  }
}

boot();
