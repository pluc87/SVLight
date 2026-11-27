export function fileSplit({ load, module, tabs, current, annotate, notes, report, wrapped }) {
  const $ = (id) => document.getElementById(id);
  const container = $("editor-panes");
  const pane = $("split-reader");
  const divider = $("split-divider");
  const selector = $("split-file");
  const toggle = $("split-toggle");
  const menu = $("file-open-menu");
  let selected;
  let view;
  let request = 0;
  let menuFile;
  let diskCopy = false;

  function sync() {
    if (pane.hidden) return;
    const files = [...tabs.values()].filter((tab) => tab.state && !tab.draft);
    if (selected && !files.includes(selected)) {
      view?.destroy();
      view = selected = undefined;
      diskCopy = false;
    }
    selector.replaceChildren(new Option("Choisir un fichier…", ""),
      ...files.map(({ name }) => new Option(name, name)));
    if (diskCopy) selector.prepend(new Option(selected.name + " · Sur disque", "disk-copy"));
    selector.value = diskCopy ? "disk-copy" : selected?.name ?? "";
    $("split-hint").hidden = Boolean(selected);
    $("split-host").hidden = !selected;
  }

  function show(shown) {
    pane.hidden = divider.hidden = !shown;
    container.classList.toggle("split", shown);
    toggle.setAttribute("aria-expanded", String(shown));
    toggle.title = toggle.ariaLabel = shown ? "Fermer le volet droit" : "Scinder l’affichage";
    if (shown) sync();
    else {
      request++;
      view?.destroy();
      view = selected = undefined;
      diskCopy = false;
    }
  }

  async function open(name) {
    show(true);
    const revision = ++request;
    try {
      const tab = await load(name);
      if (revision !== request || pane.hidden) return;
      view?.destroy();
      view = module().mountReader(tab.state, $("split-host"), (state, offset) => annotate(name, state, offset));
      module().setLineWrap(view, wrapped());
      selected = tab;
      diskCopy = false;
      module().markReview(view, notes(name));
      sync();
    } catch (error) { if (revision === request) { sync(); report(error); } }
  }

  function context(event, file) {
    event.preventDefault();
    menuFile = file;
    menu.style.left = Math.max(0, Math.min(event.clientX, innerWidth - 154)) + "px";
    menu.style.top = Math.max(0, Math.min(event.clientY, innerHeight - 36)) + "px";
    if (!menu.matches(":popover-open")) menu.showPopover();
    $("file-open-right").focus();
  }

  $("file-open-right").onclick = () => { menu.hidePopover(); open(menuFile); };
  toggle.onclick = () => {
    if (!pane.hidden) { show(false); return; }
    const alternative = [...tabs.values()].reverse().find((tab) => tab.state && !tab.draft && tab.name !== current());
    if (alternative) open(alternative.name);
    else { show(true); selector.focus(); }
  };
  $("split-close").onclick = () => { show(false); toggle.focus(); };
  selector.onchange = () => {
    if (selector.value === "disk-copy") return;
    if (selector.value) open(selector.value);
    else {
      request++;
      view?.destroy();
      view = selected = undefined;
      diskCopy = false;
      sync();
    }
  };

  function resize(value) {
    const percent = Math.max(20, Math.min(80, value));
    container.style.setProperty("--split-left", percent + "%");
    divider.setAttribute("aria-valuenow", String(Math.round(percent)));
  }
  divider.onpointerdown = (event) => {
    divider.setPointerCapture(event.pointerId);
    divider.onpointermove = (move) => {
      const bounds = container.getBoundingClientRect();
      resize((move.clientX - bounds.left) * 100 / bounds.width);
    };
  };
  divider.onlostpointercapture = () => { divider.onpointermove = null; };
  divider.onkeydown = (event) => {
    const step = { ArrowLeft: -5, ArrowRight: 5 }[event.key];
    if (!step) return;
    event.preventDefault();
    resize(Number(divider.getAttribute("aria-valuenow")) + step);
  };

  return {
    open, context, sync,
    wrap(enabled) { if (view) module().setLineWrap(view, enabled); },
    refreshAppearance() { if (view) module().setSecretMask(view); },
    snapshotLayout() { return pane.hidden ? null : { name: diskCopy ? undefined : selected?.name, width: Number(divider.getAttribute("aria-valuenow")) }; },
    async restoreLayout(layout) {
      if (!layout) return;
      if (Number.isFinite(layout.width)) resize(layout.width);
      if (typeof layout.name === "string") await open(layout.name);
      else show(true);
    },
    snapshot(tab, text) {
      show(true);
      request++;
      view?.destroy();
      view = module().mountReader(tab.state, $("split-host"), undefined, text);
      module().setLineWrap(view, wrapped());
      selected = tab;
      diskCopy = true;
      sync();
    },
    reload(tab) { if (selected === tab && !diskCopy) open(tab.name); },
    update(tab, { changes, startState }) {
      if (selected === tab && !diskCopy && view.state.doc.eq(startState.doc)) view.dispatch({ changes });
    },
    mark() { if (view && !diskCopy) module().markReview(view, notes(selected.name)); },
  };
}
