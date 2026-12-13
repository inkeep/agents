---
"@inkeep/agents-api": patch
"@inkeep/agents-core": patch
---

Fix conversation queries so `includeInternal=false` excludes internal messages and page sizes up to 200 return all requested messages. Reject fractional page numbers and limits before querying the database.
