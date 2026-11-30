---
"@inkeep/agents-api": patch
---

Keep the original schema with AI Gateway fallbacks and use strict OpenAI enforcement for compatible schemas. With a Gemini primary or fallback, use fixed properties to keep streaming and avoid JSON mode for open objects, which waits for full-reply validation and can repeat tool calls, including writes.
