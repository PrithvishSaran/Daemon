// Keeps every label in a card readable, whatever colours the model picked. A program can put text in
// the page's ink on a fill of the same lightness (an "ink" box under a default label, white on white),
// which draws an empty-looking box. After each change to the card, every element with its own text and
// every SVG label is judged against what is actually painted under it; one close to invisible gets
// `data-iui-ink="dark"|"light"` and card.css turns it readable. Labels over photos or gradients are left
// alone (nothing reliable to judge against), and so are maps.
import { inkFor, over, type Rgba } from "./legibility-math";

const ATTR = "data-iui-ink";
const SKIP = ".iui-map, .iui-html-view";
const SHAPES = "rect, circle, ellipse, path, polygon";

let probe: CanvasRenderingContext2D | null | undefined;
const parsed = new Map<string, Rgba | null>();

/** Any computed CSS colour (rgb, color(), oklch, ...) as [r, g, b, a], by painting one pixel. */
function parse(value: string): Rgba | null {
  const key = value.trim();
  if (key === "" || key === "none" || key.startsWith("url(")) return null;
  const known = parsed.get(key);
  if (known !== undefined) return known;
  if (probe === undefined) {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    probe = canvas.getContext("2d", { willReadFrequently: true });
  }
  let color: Rgba | null = null;
  if (probe) {
    probe.clearRect(0, 0, 1, 1);
    probe.fillStyle = key;
    probe.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = probe.getImageData(0, 0, 1, 1).data;
    color = [r!, g!, b!, a! / 255];
  }
  parsed.set(key, color);
  return color;
}

/** The opaque colour under an element: its own and its ancestors' backgrounds over the page canvas, or null over an image. */
function backgroundOf(element: Element, canvas: Rgba): Rgba | null {
  const layers: Rgba[] = [];
  for (let at: Element | null = element; at; at = at.parentElement) {
    const style = getComputedStyle(at);
    if (style.backgroundImage !== "none") return null;
    const color = parse(style.backgroundColor);
    if (color && color[3] > 0) {
      layers.push(color);
      if (color[3] >= 0.99) break;
    }
  }
  return layers.reduceRight<Rgba>((under, layer) => over(layer, under), canvas);
}

function hasOwnText(element: Element): boolean {
  for (const node of element.childNodes) if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) return true;
  return false;
}

/** Product of an SVG element's own and its groups' opacity, up to its svg. */
function opacityOf(element: Element): number {
  let value = 1;
  for (let at: Element | null = element; at && at.tagName.toLowerCase() !== "svg"; at = at.parentElement) value *= Number(getComputedStyle(at).opacity) || 0;
  return value;
}

/** What an SVG label is painted on: every filled shape drawn before it under its centre, over the svg's own background. */
function svgBackgroundOf(text: SVGTextElement, shapes: readonly SVGGraphicsElement[], base: Rgba): Rgba {
  const box = text.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  let under = base;
  for (const shape of shapes) {
    if (!(shape.compareDocumentPosition(text) & Node.DOCUMENT_POSITION_FOLLOWING)) break;
    const r = shape.getBoundingClientRect();
    if (x < r.left || x > r.right || y < r.top || y > r.bottom) continue;
    const style = getComputedStyle(shape);
    const fill = parse(style.fill);
    if (!fill || fill[3] === 0) continue;
    const alpha = fill[3] * (Number(style.fillOpacity) || 0) * opacityOf(shape);
    under = over([fill[0], fill[1], fill[2], alpha], under);
  }
  return under;
}

function judge(root: HTMLElement): void {
  for (const marked of root.querySelectorAll(`[${ATTR}]`)) marked.removeAttribute(ATTR);
  const canvas = parse(getComputedStyle(root).getPropertyValue("--iui-canvas")) ?? [255, 255, 255, 1];
  const verdicts: Array<[Element, "dark" | "light"]> = [];

  for (const element of root.querySelectorAll("*")) {
    if (element instanceof SVGElement || element.closest(SKIP) || !hasOwnText(element)) continue;
    const text = parse(getComputedStyle(element).color);
    const under = text && backgroundOf(element, canvas);
    const ink = text && under ? inkFor(text, under) : null;
    if (ink) verdicts.push([element, ink]);
  }

  for (const svg of root.querySelectorAll("svg")) {
    if (svg.closest(SKIP)) continue;
    const labels = svg.querySelectorAll("text");
    if (labels.length === 0) continue;
    const base = backgroundOf(svg, canvas);
    if (!base) continue;
    const shapes = [...svg.querySelectorAll<SVGGraphicsElement>(SHAPES)];
    for (const label of labels) {
      const style = getComputedStyle(label);
      const fill = parse(style.fill);
      if (!fill) continue;
      const text: Rgba = [fill[0], fill[1], fill[2], fill[3] * (Number(style.fillOpacity) || 0)];
      const ink = inkFor(text, svgBackgroundOf(label, shapes, base));
      if (ink) verdicts.push([label, ink]);
    }
  }

  for (const [element, ink] of verdicts) element.setAttribute(ATTR, ink);
}

/** Judge the card after every change to it (batched), and when `nudge()` says its colours changed. */
export function watchLegibility(root: HTMLElement): { nudge: () => void } {
  let queued = false;
  const run = () => {
    queued = false;
    observer.disconnect();
    judge(root);
    observer.takeRecords();
    observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
  };
  // A timer, not requestAnimationFrame: Chromium pauses frames in an off-screen cross-origin iframe.
  const nudge = () => {
    if (queued) return;
    queued = true;
    setTimeout(run, 60);
  };
  const observer = new MutationObserver((records) => {
    if (records.some((r) => r.attributeName !== ATTR)) nudge();
  });
  observer.observe(root, { childList: true, subtree: true, attributes: true, characterData: true });
  nudge();
  return { nudge };
}
