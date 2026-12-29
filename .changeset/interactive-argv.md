---
"@pokit/core": patch
---

Package scripts that run through pok get the real terminal, so they keep their colours and can ask questions. `r.exec` ignored `interactive` when the command was an array.
