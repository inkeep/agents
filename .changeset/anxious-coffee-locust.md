---
"@inkeep/agents-core": minor
"@inkeep/agents-api": patch
"@inkeep/agents-cli": patch
"@inkeep/agents-manage-ui": patch
"@inkeep/agents-sdk": minor
"@inkeep/create-agents": patch
"@inkeep/ai-sdk-provider": patch
---

Support GPT-6.2 Sol, GPT-6.1 Terra, GPT-6 Luna, Claude Opus, Sonnet, and Haiku 5.5, Gemini 4 Hydrogen and Neon, and Gemini 3.5 Flash-Lite, and default new Claude configurations to Sonnet 4.6.

Remove Claude Fable 5 from model pickers and drop the public `ANTHROPIC_MODELS.CLAUDE_FABLE_5` SDK export, a breaking change for code that references the constant.
