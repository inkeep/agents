---
"@inkeep/agents-core": patch
"@inkeep/agents-email": patch
"@inkeep/agents-sdk": patch
"@inkeep/ai-sdk-provider": patch
"@inkeep/agents-work-apps": patch
"@inkeep/agents-api": patch
"@inkeep/agents-cli": patch
---

Build the packages with tsdown 0.22.14 and rolldown 1.2.19 instead of tsdown 0.19.0. Module-level imports in the built packages now evaluate in the order the source declares them.
