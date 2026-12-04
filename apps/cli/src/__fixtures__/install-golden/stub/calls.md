
## Calls

Team huddles are transcribed by speaker, and each call gets a title, summary and action items when it ends; `swarm trigger add --on call_ended` runs then. When work refers to what was said on a call, read it and cite the words rather than paraphrase them.

```bash
swarm calls                        # team call history, live calls first
swarm call <id>                    # one call: summary + action items, and which lines were filmed
swarm call <id> --transcript       # full transcript, lines labeled cl-42:15 (cl-42:15-25 reads a range)
swarm call snap cl-42:15           # the call's screen when line 15 was said, as a PNG
```

`cl-42:15-25` on its own line renders those lines with their speakers. When the words point at something on screen ("this button", "the second chart"), snap that moment and read it before acting on it. `swarm guide calls` covers frames, crops and live calls.
<!-- cast @VERSION@ -->
<!-- /swarm-calls -->
