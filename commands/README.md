# Command playbooks

The Console view runs *playbooks*: markdown files handed to `claude -p` as the
full prompt (slash commands don't resolve reliably in `-p` mode, so the server
inlines the file and substitutes `$ARGUMENTS` with the URL(s) you enter).

One file per command — `commands/<id>.md`, where `<id>` matches an entry in the
`COMMANDS` list at the top of `ui/index.html`. Playbooks encode *your* team's
knowledge (product context, routing, tone), which is exactly why the real ones
are gitignored here: they're organization-specific and often sensitive.

`triage.example.md` shows the shape. Write commands are gated in the UI behind
an explicit preview/confirm dialog — mark them `destructive: true` in
`COMMANDS` so the gate applies.
