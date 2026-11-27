import { element } from "./dom.js";
import { t } from "./i18n.js";

let loading;
let number = 0;
let palette;

function renderer() {
  return loading ??= import("mermaid").then(({ default: mermaid }) => {
    return mermaid;
  });
}

async function draw(code) {
  const block = code.parentElement;
  const text = code.textContent;
  if (text.length > 12000 || !block) return;
  try {
    const mermaid = await renderer();
    if (!code.isConnected) return;
    const theme = document.documentElement.dataset.theme === "light" ? "default" : "dark";
    if (palette !== theme) {
      palette = theme;
      mermaid.initialize({ startOnLoad: false, securityLevel: "strict", theme,
        htmlLabels: false, maxTextSize: 12000, maxEdges: 400, suppressErrorRendering: true,
        secure: ["secure", "securityLevel", "startOnLoad", "htmlLabels",
          "maxTextSize", "maxEdges", "suppressErrorRendering", "dompurifyConfig"] });
    }
    const { svg } = await mermaid.render("svlight-diagram-" + ++number, text);
    if (!code.isConnected || svg.length > 1_000_000) return;
    const figure = element("figure", "", "markdown-diagram");
    const image = element("img");
    image.alt = t("Diagramme Mermaid", "Mermaid diagram");
    image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
    const source = element("details");
    source.append(element("summary", t("Source Mermaid", "Mermaid source")), block.cloneNode(true));
    figure.append(image, source);
    block.replaceWith(figure);
  } catch {
    if (code.isConnected) block.before(element("small",
      t("Impossible de dessiner ce diagramme Mermaid.", "This Mermaid diagram could not be rendered."), "linked-meta"));
  }
}

document.addEventListener("vslight:appearancechange", () => {
  const expected = document.documentElement.dataset.theme === "light" ? "default" : "dark";
  if (palette === expected) return;
  const codes = [];
  for (const diagram of document.querySelectorAll(".markdown-diagram")) {
    const source = diagram.querySelector("pre");
    if (!source) continue;
    diagram.replaceWith(source);
    codes.push(source.firstElementChild);
  }
  drawDiagrams(codes);
});

export async function drawDiagrams(codes) {
  for (const code of codes.slice(0, 20)) await draw(code);
}
