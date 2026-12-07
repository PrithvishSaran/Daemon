// The renderer page inside a show_ui card: dsh's chat (React 18) draws a sandboxed iframe, and this page
// (React 19, OpenUI) renders the card's openui-lang program in it. Messages with the card:
//   in:  { source: "daemon-openui-host", type: "program", program, streaming, theme, font, canvas }
//   out: { source: "daemon-openui", type: "ready" | "height" | "say" | "open" | "errors", ... }
import { Renderer, type ActionEvent, type OpenUIError } from "@openuidev/react-lang";
import { Component, useCallback, useEffect, useState, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { installApiShim } from "./browser-api";
import { watchLegibility } from "./legibility";
import "./reset.css";
import "./card.css";
import { runLibraryAction } from "./lib/actions";
import { library } from "./lib/library";

type Theme = "light" | "dark";
type Outbound =
  | { type: "ready" }
  | { type: "height"; height: number }
  | { type: "say"; text: string }
  | { type: "open"; url: string }
  | { type: "errors"; errors: string[] };

const post = (message: Outbound) => window.parent.postMessage({ source: "daemon-openui", ...message }, "*");

installApiShim();
const legibility = watchLegibility(document.body);

/** What a button that talks back sends as the owner's next message: its text, then any context and form values. */
function spoken(event: ActionEvent): string {
  const parts = [event.humanFriendlyMessage.trim()];
  const context = event.params.context;
  if (context !== undefined && context !== null && context !== "") parts.push(typeof context === "string" ? context : JSON.stringify(context));
  const form = event.formState;
  if (form && Object.keys(form).length > 0) parts.push(JSON.stringify(form));
  return parts.filter(Boolean).join("\n\n");
}

class Boundary extends Component<{ children: ReactNode }, { failed: string | null }> {
  override state = { failed: null as string | null };
  static getDerivedStateFromError(error: unknown) {
    return { failed: error instanceof Error ? error.message : String(error) };
  }
  override render() {
    if (this.state.failed !== null) return <p className="daemon-openui-failed">This card could not be drawn: {this.state.failed}</p>;
    return this.props.children;
  }
}

function Card() {
  const [program, setProgram] = useState("");
  const [streaming, setStreaming] = useState(true);
  const [theme, setTheme] = useState<Theme>("light");

  useEffect(() => {
    const listen = (event: MessageEvent) => {
      if (event.source !== window.parent) return;
      const data = event.data as { source?: string; type?: string; program?: unknown; streaming?: unknown; theme?: unknown; font?: unknown; canvas?: unknown };
      if (data?.source !== "daemon-openui-host" || data.type !== "program") return;
      if (typeof data.program === "string") setProgram(data.program);
      setStreaming(data.streaming === true);
      const next: Theme = data.theme === "dark" ? "dark" : "light";
      document.documentElement.dataset.theme = next;
      setTheme(next);
      // The chat's own font, so the card reads as part of the reply.
      if (typeof data.font === "string" && data.font !== "") document.documentElement.style.setProperty("--openui-font-body", data.font);
      // The chat's own background as the card's canvas, so an outline Card is the chat's colour.
      if (typeof data.canvas === "string" && /^(rgb|#|color\(|oklch)/.test(data.canvas)) document.documentElement.style.setProperty("--openui-foreground", data.canvas);
      legibility.nudge();
    };
    window.addEventListener("message", listen);
    post({ type: "ready" });
    return () => window.removeEventListener("message", listen);
  }, []);

  // The card's height, for the iframe around it. A sandboxed iframe is a cross-origin frame, and Chromium
  // stops rendering such frames while they are hidden or tiny, so ResizeObserver alone can stall:
  // DOM changes, image loads and a timer measure too, and only a changed height is sent.
  useEffect(() => {
    let last = -1;
    let queued = false;
    const measure = () => {
      queued = false;
      const height = Math.ceil(Math.max(document.body.getBoundingClientRect().height, document.body.scrollHeight));
      if (height !== last) {
        last = height;
        post({ type: "height", height });
      }
    };
    const soon = () => {
      if (!queued) {
        queued = true;
        setTimeout(measure, 30);
      }
    };
    const resize = new ResizeObserver(soon);
    resize.observe(document.body);
    const mutations = new MutationObserver(soon);
    mutations.observe(document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    document.addEventListener("load", soon, true);
    const timer = setInterval(measure, 1000);
    measure();
    return () => {
      resize.disconnect();
      mutations.disconnect();
      document.removeEventListener("load", soon, true);
      clearInterval(timer);
    };
  }, []);

  const onAction = useCallback((event: ActionEvent) => {
    if (event.type === "open_url") {
      const url = event.params.url;
      if (typeof url === "string") post({ type: "open", url });
      return;
    }
    if (event.type === "continue_conversation") {
      const text = spoken(event);
      if (text) post({ type: "say", text });
      return;
    }
    void runLibraryAction(event);
  }, []);

  const onError = useCallback((errors: OpenUIError[]) => {
    if (errors.length > 0) post({ type: "errors", errors: errors.map((e) => `${e.code}: ${e.message}`) });
  }, []);

  return (
    <div className="daemon-openui" data-theme={theme}>
      <Boundary>
        {program ? <Renderer response={program} library={library} isStreaming={streaming} onAction={onAction} onError={onError} /> : null}
      </Boundary>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<Card />);
