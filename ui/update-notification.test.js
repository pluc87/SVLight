import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";

class FixtureElement {
  constructor() {
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.textContent = "";
  }
  append(...children) { this.children.push(...children); }
  setAttribute(name, value) { this.attributes[name] = value; }
  remove() { this.removed = true; }
}

test("notification actions, plain text, bilingual rerender and disposal", async () => {
  const document = new EventTarget();
  document.createElement = () => new FixtureElement();
  document.documentElement = {};
  document.body = { nodeType: 0 };
  document.querySelector = () => null;
  document.querySelectorAll = () => [];
  document.getElementById = () => null;
  let language = "fr";
  Object.assign(globalThis, {
    document,
    window: new EventTarget(),
    localStorage: { getItem: () => language },
    Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
    MutationObserver: class { disconnect() {} },
  });
  const { initI18n } = await import("./i18n.js");
  const { updateNotification } = await import("./update-notification.js");
  initI18n();
  const host = new FixtureElement();
  let scheduled;
  let deferred;
  let finishScheduling;
  const notification = updateNotification(host, {
    schedule(packageId) {
      scheduled = packageId;
      return new Promise((resolve) => { finishScheduling = resolve; });
    },
    async later(packageId) { deferred = packageId; },
  });
  const [notice] = host.children;
  const [message, details, buttons] = notice.children;
  const [install, later] = buttons.children;
  const candidate = { version: "1.1.0", packageId: "verified", notes: "<script>notes</script>" };
  assert.equal(notice.hidden, true);
  notification.show({ phase: "available", candidate });
  assert.equal(message.attributes.role, "status");
  assert.match(message.textContent, /Mise à jour de SVLight disponible · 1\.1\.0/);
  assert.equal(details.children[1].textContent, candidate.notes);

  install.onclick();
  assert.equal(scheduled, "verified");
  assert.equal(later.disabled, true);
  later.onclick();
  assert.equal(deferred, undefined);
  finishScheduling();
  await setImmediate();
  notification.show({ phase: "scheduled", candidate });
  assert.equal(install.hidden, true);
  assert.equal(later.hidden, false);

  language = "en";
  const storage = new Event("storage");
  storage.key = "vslight.uiLanguage";
  window.dispatchEvent(storage);
  assert.equal(message.textContent, "Update scheduled for shutdown · 1.1.0");
  assert.equal(later.textContent, "Later");
  later.onclick();
  await setImmediate();
  assert.equal(deferred, "verified");
  notification.show({ phase: "later", candidate });
  assert.equal(notice.hidden, true);

  notification.destroy();
  assert.equal(notice.removed, true);
});
