// Run once by build.mjs under Node (CSS and fonts loaded as nothing): the parts of the library the host
// needs without a browser. The prompt is the chat prompt of open-intelligent-ui with a preamble for a
// tool argument instead of a whole reply; the schema is what the host's parser checks programs against.
import { library } from "./lib/library";
import { promptOptions } from "./lib/prompt-options";

const PREAMBLE = [
  "The show_ui tool draws an interactive card in the chat: a working tool, a plan the user can edit, a map, photos, a chart, a calculator, a checklist, a game.",
  "Its `program` argument is a program in openui-lang, a declarative UI language described below. Write openui-lang only into that argument, never into your reply text.",
  "Everything below describes that argument: where it says \"response\", read \"program\".",
].join(" ");

export const prompt = library.prompt({ ...promptOptions, preamble: PREAMBLE });
export const schema = { root: library.root, schema: library.toJSONSchema() };
