export function conversationScroll(log, signal) {
  let following = true;
  let position = 0;
  let restoring = false;
  let frame;

  function setFollowing(value) {
    following = value;
    log.toggleAttribute("data-reading-history", !value);
  }

  function readPosition() {
    if (restoring || !log.clientHeight || log.scrollTop === position) return;
    position = log.scrollTop;
    setFollowing(log.scrollHeight - log.clientHeight - position <= 2);
  }

  function update() {
    if (frame !== undefined || (!following && !restoring)) return;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      readPosition();
      if (log.clientHeight && (following || restoring)) {
        log.scrollTop = following ? log.scrollHeight : position;
        position = log.scrollTop;
      }
      restoring = false;
    });
  }

  function restore() {
    restoring = true;
    update();
  }

  function jump() {
    setFollowing(true);
    restore();
  }

  log.addEventListener("scroll", readPosition, { passive: true, signal });
  signal?.addEventListener("abort", () => cancelAnimationFrame(frame), { once: true });

  return {
    update, restore,
    reset: jump,
  };
}
