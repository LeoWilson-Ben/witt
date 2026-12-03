(() => {
  "use strict";

  // Lightweight, zero-dependency port of Google Antigravity's ring particle field.
  // Optimized for low CPU/GPU overhead: renders across both welcome and active chats,
  // pauses automatically on window blur / background tabs / power-paused mode,
  // uses 1x DPR, precomputed color LUTs, and lineCap="round" capsules.

  const LIGHT_COLORS = [
    [44, 100, 237],  // #2c64ed
    [248, 66, 66],   // #f84242
    [255, 207, 3],   // #ffcf03
  ];
  const DARK_COLORS = [
    [113, 137, 255], // #7189ff
    [48, 116, 249],  // #3074f9
    [155, 114, 203], // #9b72cb
  ];

  const LUT_SIZE = 64;
  function buildColorLut(palette) {
    const [c1, c2, c3] = palette;
    const h = 0.78;
    const lut = new Array(LUT_SIZE);
    for (let i = 0; i < LUT_SIZE; i += 1) {
      const progress = i / (LUT_SIZE - 1);
      let r, g, b;
      if (progress < h) {
        const k = progress / h;
        r = c1[0] + (c2[0] - c1[0]) * k;
        g = c1[1] + (c2[1] - c1[1]) * k;
        b = c1[2] + (c2[2] - c1[2]) * k;
      } else {
        const k = (progress - h) / (1 - h);
        r = c2[0] + (c3[0] - c2[0]) * k;
        g = c2[1] + (c3[1] - c2[1]) * k;
        b = c2[2] + (c3[2] - c2[2]) * k;
      }
      lut[i] = `rgb(${r | 0},${g | 0},${b | 0})`;
    }
    return lut;
  }

  const LIGHT_LUT = buildColorLut(LIGHT_COLORS);
  const DARK_LUT = buildColorLut(DARK_COLORS);

  function hash2(ix, iy) {
    let n = (ix * 374761393 + iy * 668265263) | 0;
    n = (n ^ (n >>> 13)) * 1274126177;
    return ((n ^ (n >>> 16)) >>> 0) / 4294967295;
  }

  function smoothNoise(x, y) {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const fx = x - ix;
    const fy = y - iy;
    const ux = fx * fx * (3 - 2 * fx);
    const uy = fy * fy * (3 - 2 * fy);
    const a = hash2(ix, iy);
    const b = hash2(ix + 1, iy);
    const c = hash2(ix, iy + 1);
    const d = hash2(ix + 1, iy + 1);
    return (a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy) * 2 - 1;
  }

  function smoothstep(edge0, edge1, x) {
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
  }

  function init() {
    const shell = document.querySelector(".app-shell");
    if (!shell || document.querySelector("#antigravityParticlesBg")) return;

    const canvas = document.createElement("canvas");
    canvas.id = "antigravityParticlesBg";
    canvas.className = "antigravity-bg-canvas";
    canvas.setAttribute("aria-hidden", "true");
    shell.insertBefore(canvas, shell.firstChild);

    const ctx = canvas.getContext("2d", { alpha: true });
    if (!ctx) return;

    const reducedMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    let width = 0;
    let height = 0;
    let particles = [];
    let isDark = document.documentElement.dataset.theme === "dark";
    let windowFocused = !document.hidden;

    let ringX = 0;
    let ringY = -0.06;
    let targetX = 0;
    let targetY = -0.06;
    let lastPointerAt = 0;
    let rafId = 0;
    let startAt = performance.now();
    let lastDrawAt = 0;
    let activeStage = true;

    function isStageEligible() {
      if (document.hidden || !windowFocused) return false;
      if (document.body.classList.contains("power-paused")) return false;
      return true;
    }

    function rebuildParticles() {
      const area = Math.max(1, width * height);
      const isCompact = width < 680;
      const targetCount = reducedMotion
        ? Math.min(100, Math.round(area / 9000))
        : Math.max(110, Math.min(isCompact ? 140 : 220, Math.round(area / (isCompact ? 4500 : 5800))));
      const cols = Math.max(11, Math.round(Math.sqrt(targetCount * (width / Math.max(1, height)))));
      const rows = Math.max(9, Math.round(targetCount / cols));
      const cellW = 2 / cols;
      const cellH = 2 / rows;
      const list = [];
      for (let r = 0; r < rows; r += 1) {
        for (let c = 0; c < cols; c += 1) {
          const rx = -1 + (c + 0.15 + Math.random() * 0.7) * cellW;
          const ry = -1 + (r + 0.15 + Math.random() * 0.7) * cellH;
          list.push({ rx, ry, scale: 0.25 });
        }
      }
      particles = list;
    }

    function clearCanvas() {
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, width, height);
    }

    function stopLoop(clear = false) {
      if (rafId) {
        cancelAnimationFrame(rafId);
        rafId = 0;
      }
      if (clear) clearCanvas();
    }

    function syncActivity() {
      canvas.style.opacity = "";
      const shouldRun = isStageEligible();
      activeStage = shouldRun;
      if (!shouldRun) {
        stopLoop(false);
        return;
      }
      if (!rafId) {
        lastDrawAt = 0;
        rafId = requestAnimationFrame(drawFrame);
      }
    }

    function resize() {
      const rect = shell.getBoundingClientRect();
      const nextW = Math.max(1, Math.round(rect.width));
      const nextH = Math.max(1, Math.round(rect.height));
      if (nextW === width && nextH === height && particles.length) return;
      width = nextW;
      height = nextH;
      // 1x logical canvas cuts pixel fill work by >55% on HiDPI screens with virtually identical soft-dot look.
      canvas.width = width;
      canvas.height = height;
      rebuildParticles();
      if (reducedMotion && isStageEligible()) {
        drawFrame(performance.now());
      }
    }

    const syncTheme = () => {
      isDark = document.documentElement.dataset.theme === "dark";
      if (reducedMotion && isStageEligible()) drawFrame(performance.now());
    };
    new MutationObserver(syncTheme).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-theme-mode"],
    });

    new MutationObserver(syncActivity).observe(document.body, {
      attributes: true,
      attributeFilter: ["class"],
    });

    if (typeof ResizeObserver === "function") {
      new ResizeObserver(() => resize()).observe(shell);
    }
    window.addEventListener("resize", resize, { passive: true });

    let pointerScheduled = false;
    window.addEventListener("pointermove", (event) => {
      if (!activeStage || pointerScheduled) return;
      pointerScheduled = true;
      requestAnimationFrame(() => {
        pointerScheduled = false;
        if (!activeStage || !width || !height) return;
        const rect = shell.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const nx = ((event.clientX - rect.left) / rect.width) * 2 - 1;
        const ny = ((event.clientY - rect.top) / rect.height) * 2 - 1;
        if (nx >= -1.1 && nx <= 1.1 && ny >= -1.1 && ny <= 1.1) {
          targetX = Math.max(-0.85, Math.min(0.85, nx));
          targetY = Math.max(-0.85, Math.min(0.85, ny));
          lastPointerAt = performance.now();
        }
      });
    }, { passive: true });

    function drawFrame(now) {
      rafId = 0;
      if (!isStageEligible()) {
        activeStage = false;
        return;
      }
      // ~24fps cap keeps welcome animation smooth without competing with UI interactions.
      if (!reducedMotion && lastDrawAt && now - lastDrawAt < 42) {
        rafId = requestAnimationFrame(drawFrame);
        return;
      }
      lastDrawAt = now;

      const tSec = (now - startAt) * 0.001;
      const time = tSec * 0.5;

      if (now - lastPointerAt > 2400) {
        targetX = Math.sin(tSec * 0.28) * 0.32 + Math.cos(tSec * 0.17) * 0.12;
        targetY = Math.cos(tSec * 0.23) * 0.24 + Math.sin(tSec * 0.14) * 0.10;
      }

      ringX += (targetX - ringX) * 0.055;
      ringY += (targetY - ringY) * 0.055;

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, width, height);
      ctx.lineCap = "round";

      const aspect = width / Math.max(1, height);
      const halfW = width * 0.5;
      const halfH = height * 0.5;
      const ringRadius = 0.34 + Math.sin(tSec * 0.7) * 0.045;
      const ringWidth = 0.055;
      const ringWidth2 = 0.145;
      const ringDisplacement = 0.52;
      const baseScale = Math.max(0.75, Math.min(1.25, Math.min(width, height) / 860));
      const lut = isDark ? DARK_LUT : LIGHT_LUT;
      const maxAlpha = isDark ? 0.54 : 0.58;

      for (let i = 0; i < particles.length; i += 1) {
        const p = particles[i];
        const dx = (p.rx - ringX) * aspect;
        const dy = p.ry - ringY;
        const dist = Math.sqrt(dx * dx + dy * dy);

        const n0 = smoothNoise(p.rx * 1.4 + 18.49 + time * 0.22, p.ry * 1.4 + 72.97 - time * 0.18);
        const dist1 = dist + n0 * 0.02;

        let t1 = smoothstep(ringRadius - ringWidth * 2, ringRadius, dist) -
          smoothstep(ringRadius, ringRadius + ringWidth, dist1);
        let t2 = smoothstep(ringRadius - ringWidth2 * 2, ringRadius, dist) -
          smoothstep(ringRadius, ringRadius + ringWidth2, dist1);
        const t3 = smoothstep(ringRadius + ringWidth2, ringRadius, dist);

        t1 = t1 * t1;
        t2 = t2 * t2 * t2;

        let targetScale = t1 + t2 * 2.6 + t3 * 0.36;
        const nS = (n0 + 1.35) * 0.5;
        targetScale += nS * nS * 0.42;

        p.scale += (targetScale - p.scale) * 0.28;

        const alpha = smoothstep(0.14, 0.34, p.scale) * maxAlpha;
        if (alpha < 0.03) continue;

        const n1 = smoothNoise(p.rx * 3.4 + 88.49 + time * 0.28, p.ry * 3.4 + 32.43);
        const distClamped = dist < 1 ? dist : 1;
        const waveX = Math.sin(p.rx * 10 + time * 2.4) * 0.012 * distClamped;
        const waveY = Math.cos(p.ry * 10 + time * 1.9) * 0.012 * distClamped;
        const push = (t2 > 0 ? Math.sqrt(t2) : 0) * ringDisplacement * 0.24;

        const fx = p.rx + n1 * 0.024 + waveX - (ringX - p.rx) * push;
        const fy = p.ry + n0 * 0.024 + waveY - (ringY - p.ry) * push;

        const sx = halfW + fx * halfW;
        const sy = halfH + fy * halfH;

        const angle = Math.atan2(fy - ringY, (fx - ringX) * aspect) + n1 * 0.42;
        const len = Math.max(2.6, Math.min(11.5, p.scale * 4.6 * baseScale));
        const thick = Math.max(1.4, len * 0.36);
        const halfSpan = Math.max(0.2, (len - thick) * 0.5);
        const ux = Math.cos(angle) * halfSpan;
        const uy = Math.sin(angle) * halfSpan;

        const nCol = (n0 * 0.6 + n1 * 0.4 + 1) * 0.5;
        const colorProgress = smoothstep(0, 0.78, nCol * nCol);
        const lutIndex = Math.max(0, Math.min(LUT_SIZE - 1, (colorProgress * (LUT_SIZE - 1)) | 0));

        ctx.globalAlpha = alpha > 1 ? 1 : alpha;
        ctx.strokeStyle = lut[lutIndex];
        ctx.lineWidth = thick;
        ctx.beginPath();
        ctx.moveTo(sx - ux, sy - uy);
        ctx.lineTo(sx + ux, sy + uy);
        ctx.stroke();
      }

      if (!reducedMotion) {
        rafId = requestAnimationFrame(drawFrame);
      }
    }

    document.addEventListener("visibilitychange", syncActivity);
    window.addEventListener("blur", () => {
      windowFocused = false;
      syncActivity();
    });
    window.addEventListener("focus", () => {
      windowFocused = true;
      syncActivity();
    });

    resize();
    syncActivity();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init, { once: true });
  } else {
    init();
  }
})();
