# @daemon/models

Keeps the model picker equal to what the signed-in ChatGPT account is offered. New releases appear
with no daemon update.

`src/codex.ts` reads the account's list from the Codex models endpoint and turns each listed model
into a dsh route entry. `src/plugin.ts` runs in the host: it refreshes shortly after boot and every
six hours, and saves a changed list through dsh's ConfigEditor, which applies it live.

What it guards:

- A failed or empty answer changes nothing; the last good list stays.
- Models the account hides (`visibility: hide`) stay out of the picker.
- The host's default model is kept even if the account stops listing it, so existing chats still open.

Only the ChatGPT sign-in route (`openai-codex`) is covered. Routes using an OpenAI API key keep dsh's
own catalog.
