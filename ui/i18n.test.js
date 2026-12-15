import assert from "node:assert/strict";
import { test } from "node:test";
import english from "./locale-en.js";
import german from "./locale-de.js";
import spanish from "./locale-es.js";

test("German and Spanish cover the English catalog and preserve template parameters", () => {
  for (const [locale, catalog] of [["de", german], ["es", spanish]]) {
    for (const [key, value] of Object.entries(english)) {
      assert.ok(catalog[key]?.trim(), locale + " missing " + key);
      for (const parameter of value.match(/\$[1-9]|\{[\w-]+\}/g) || []) {
        assert.ok(catalog[key].includes(parameter), locale + " missing " + parameter + " in " + key);
      }
    }
  }
});

test("backend errors follow the interface language and retain command output", async () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  try {
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true, value: { getItem: () => "en" },
    });
    const english = await import("./i18n.js");
    const message = "Le terminal ne lit plus les saisies.";
    assert.equal(english.backendError(message), "The terminal is no longer accepting input.");
    assert.equal(english.backendError("Paramètre invalide : threadId"), "Invalid parameter: threadId");
    const output = "fatal: unable to checkout branch test";
    assert.equal(english.backendError(output), output);

    Object.defineProperty(globalThis, "localStorage", {
      configurable: true, value: { getItem: () => "fr" },
    });
    const french = await import("./i18n.js?fr");
    assert.equal(french.backendError(message), message);
    for (const [code, locale, expected] of [
      ["de", "de-DE", "Ungültiger Parameter: threadId"],
      ["es", "es-ES", "Parámetro no válido: threadId"],
    ]) {
      Object.defineProperty(globalThis, "localStorage", {
        configurable: true, value: { getItem: () => code },
      });
      const local = await import("./i18n.js?" + code);
      assert.equal(local.uiLocale(), locale);
      assert.equal(local.backendError("Paramètre invalide : threadId"), expected);
      assert.equal(local.backendError(output), output);
    }
  } finally {
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else delete globalThis.localStorage;
  }
});
