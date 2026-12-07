# @daemon/openui

## Summary

Generative UI in daemon's **Chat** preset: the model answers with interactive cards (a day plan on a
map, photos, a calculator, a checklist, a chart, a small game) drawn in the app's chat. The component
library and its language, openui-lang, come from
[thesysdev/open-intelligent-ui](https://github.com/thesysdev/open-intelligent-ui) (MIT, commit `9df2e64`), vendored into `renderer/` and built
into `lib/` here, so nothing outside daemon is needed to run it.

| Part | File | What it does |
|---|---|---|
| Agent tool `@daemon/openui/tools` | `src/tools-plugin.ts`, `src/check.ts`, `src/teaching.ts` | In every pickable preset: the `show_ui` tool (`title`, `program`). Elsewhere than Chat the prompt carries only `CARDS_GUIDE` (when a card helps, about 200 words) and the `ui_guide` tool returns the openui-lang guide when the session draws its first card. With `config.teaching` (the `daemon-chat` preset) the prompt instead carries two sections, how to teach and explain with cards (`teaching.ts`: intuition first, step-through and formula-explorer cards, one-question-at-a-time quizzes that never reveal an unattempted answer, what runs in the card versus what needs a new turn, simulations labelled as such, readable colours) and the openui-lang guide (`lib/prompt.md`, about 9k tokens). The host checks the finished program with OpenUI's own parser and refuses a broken one with its exact problems, so the model fixes it and calls again |
| Host row `daemon-openui` | `src/plugin.ts` | Serves `lib/renderer.{js,css}` at `/api/daemon-openui/` through dsh's authenticated `connection/request` waterfall (gzip, ETag, read again after a rebuild) |
| Browser half | `lib/client.js` | The card: a sandboxed iframe (`allow-scripts allow-popups`, opaque origin) that the page posts the renderer into, then the program as it streams. While a turn runs the card is in the `show_ui` tool row; once it completes dsh folds the steps away, so the turn's cards are drawn under the reply (`conversation.chat.turnTail`, one hidden chat node per successful call). Follows dsh's light/dark theme and font, and sends the chat's own background as the card's canvas, so a card is the chat's colour; the iframe's `color-scheme` matches the theme (a mismatch makes Chromium paint an opaque `#121212` backdrop). A button that talks back (`@ToAssistant`) sends the owner's next message; links open in a new tab |
| Legibility pass | `renderer/src/legibility.ts` | After every change to a card, each element with its own text and each SVG label is judged against what is painted under it (backgrounds composited up the tree; for SVG, the filled shapes drawn before it under its centre). A label below 2:1 contrast (white on white, ink on an "ink" fill) gets `data-iui-ink="dark"\|"light"` and `card.css` makes it readable. Labels over photos or gradients, maps and HTML views are left alone |
| Renderer source | `renderer/` | Not a workspace package. `src/lib/` is the upstream library (one change: MapLibre's worker runs from a Blob URL, `basemap.ts`); `src/entry.tsx` is the card page (React 19); `src/browser-api.ts` answers the library's `/api/wiki`, `/api/image-search` and `/api/street-route` in the browser (Wikipedia, Commons, OSRM; all allow cross-origin calls) |

## Use this package

The bundle mounts it (`packages/bundle/cordis.patch.yml`): the host row, and `@daemon/openui/tools`
in the `daemon-chat` preset. Nothing to install.

Rebuild `lib/` after changing anything in `renderer/` (Node 24):

```
cd packages/openui/renderer
npm ci
npm run build      # lib/renderer.js, renderer.css, lang-core.mjs, schema.json, prompt.md
npm run typecheck
```

The running host serves the rebuilt renderer on the next page load, and dsh hot-reloads
`lib/client.js` when it changes.

## Known limitations

- Each card carries its own copy of the renderer (3.4 MB of script, posted from one fetch per page),
  so the iframe mounts only when the card nears the viewport.
- Photos and map routes come from public services (Wikipedia, Wikimedia Commons, OSRM's demo
  server, OpenFreeMap tiles) straight from the owner's browser.
- The renderer's own React and OpenUI versions are pinned in `renderer/package.json`; dsh's chat
  stays on React 18.
