(() => {
  const boot = document.getElementById("bootScreen");
  const video = document.getElementById("bootIntroVideo");
  const lockup = document.getElementById("bootSilkLockup");
  const skipBtn = document.getElementById("bootSkipHint");
  if (!boot || !lockup) return;

  const motion = matchMedia("(prefers-reduced-motion: reduce)");
  let cleaned = false;
  let appReady = false;
  let videoDone = false;
  let dismissFn = null;
  const timers = [];

  function schedule(fn, ms) {
    const id = setTimeout(fn, ms);
    timers.push(id);
    return id;
  }

  function cleanup() {
    if (cleaned) return;
    cleaned = true;
    while (timers.length) clearTimeout(timers.pop());
    if (video) {
      video.removeEventListener("loadeddata", onVideoReady);
      video.removeEventListener("playing", onVideoReady);
      video.removeEventListener("timeupdate", onTimeUpdate);
      video.removeEventListener("ended", onVideoEnded);
      video.removeEventListener("error", onVideoError);
      try { video.pause(); } catch {}
    }
    boot.removeEventListener("click", onSkip);
    if (skipBtn) skipBtn.removeEventListener("click", onSkip);
    window.removeEventListener("keydown", onKeyDown);
  }

  function tryFinish() {
    if (cleaned || !appReady || !videoDone) return;
    const cb = dismissFn;
    cleanup();
    if (typeof cb === "function") {
      cb();
    } else if (boot.isConnected && !boot.classList.contains("leaving")) {
      boot.classList.add("leaving");
      setTimeout(() => boot.remove(), 580);
    }
  }

  function finishVideo(withFlash) {
    if (videoDone || cleaned) return;
    videoDone = true;
    if (withFlash) {
      lockup.classList.add("fade-out");
      boot.classList.add("flashing");
      schedule(tryFinish, 140);
    } else {
      tryFinish();
    }
  }

  function onVideoReady() {
    if (cleaned) return;
    boot.classList.add("video-ready");
  }

  function onTimeUpdate() {
    if (cleaned || !video || !Number.isFinite(video.duration) || video.duration <= 0) return;
    const remaining = video.duration - video.currentTime;
    if (remaining <= 0.58) lockup.classList.add("fade-out");
    if (remaining <= 0.30) boot.classList.add("flashing");
  }

  function onVideoEnded() {
    finishVideo(true);
  }

  function onVideoError() {
    finishVideo(false);
  }

  function onSkip(event) {
    if (event) event.stopPropagation();
    finishVideo(false);
  }

  function onKeyDown(event) {
    if (event.key === "Escape" || event.key === " ") {
      finishVideo(false);
    }
  }

  window.__wittBootController = {
    requestDismiss(cb) {
      dismissFn = cb;
      appReady = true;
      tryFinish();
    },
    skip() {
      finishVideo(false);
    },
  };

  if (motion.matches || !video) {
    lockup.classList.add("focus");
    videoDone = true;
    return;
  }

  boot.addEventListener("click", onSkip);
  if (skipBtn) skipBtn.addEventListener("click", onSkip);
  window.addEventListener("keydown", onKeyDown);

  video.muted = true;
  video.playsInline = true;
  video.addEventListener("loadeddata", onVideoReady);
  video.addEventListener("playing", onVideoReady);
  video.addEventListener("timeupdate", onTimeUpdate);
  video.addEventListener("ended", onVideoEnded);
  video.addEventListener("error", onVideoError);

  schedule(() => {
    if (!cleaned) lockup.classList.add("focus");
  }, 240);

  // Hard safety cap so slow networks or blocked autoplay never stall startup.
  schedule(() => {
    if (!videoDone) finishVideo(boot.classList.contains("video-ready"));
  }, 4200);

  if (video.readyState >= 2) onVideoReady();
  const playPromise = video.play();
  if (playPromise && typeof playPromise.catch === "function") {
    playPromise.catch(() => {
      finishVideo(false);
    });
  }
})();
