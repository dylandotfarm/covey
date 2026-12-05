/**
 * The DOM of a panel (#249). `@covey/client` decides what a panel says
 * (`panelBoxes`, `panelPlain`); this paints it with elements, as the TUI paints
 * it with Ink and the phone with React Native. Every row is one element whose
 * text is `panelPlain` of its line, so the three clients read the same words.
 *
 * Nothing here builds HTML from a string: a row's text is a text node and a
 * link's address is an attribute, so what an extension prints can never be
 * markup. A link is `http` or `https`, which the daemon already checked.
 */
import { panelPlain, type PanelBox, type PanelLine } from "@covey/client";
import { h } from "./dom.js";

function row(l: PanelLine): HTMLElement {
  const text = panelPlain(l);
  switch (l.kind) {
    case "status": return h("div", { class: "panel-row status" }, h("span", { class: `dot ${l.tone ?? "idle"}`, "aria-hidden": "true" }), h("span", { class: "text" }, text));
    case "meter": return h("div", { class: "panel-row meter" }, h("span", { class: "text" }, text), h("span", { class: "bar", role: "meter", "aria-valuenow": String(Math.round((l.fraction ?? 0) * 100)), "aria-valuemin": "0", "aria-valuemax": "100" }, h("span", { class: "fill", style: `width:${Math.round((l.fraction ?? 0) * 100)}%` })));
    default:
      if (l.link) return h("div", { class: "panel-row link" }, h("a", { href: l.link.url, target: "_blank", rel: "noopener noreferrer" }, text));
      return h("div", { class: "panel-row" }, h("span", { class: "text" }, text));
  }
}

/** One panel. The notice is inside it: a failure is a row of the box, never a thing beside it. */
export function panelNode(b: PanelBox): HTMLElement {
  return h("section", { class: `panel ${b.tone}`, "data-panel": b.key },
    h("h3", { class: "panel-title" }, b.title),
    ...b.lines.map(row),
    b.notice ? h("p", { class: "panel-notice" }, b.notice) : null,
  );
}
