# Obsidian Memory Consolidation Graph

让 Obsidian 像记忆一样生长：阈值型知识神经网络。

Memory Consolidation Graph is an Obsidian plugin for turning a growing vault into a staged long-term memory system. It helps you decide what deserves durable memory, which links are worth strengthening, and which graph islands should stay under observation.

The goal is not to create more links. The goal is to make the vault more callable, explainable, and useful for future decisions.

## Why This Exists

Many Obsidian vaults grow in size but not in judgment quality:

- notes are saved, but stable conclusions are hard to find
- backlinks exist, but the relationship is unclear
- temporary ideas become mixed with durable knowledge
- graph islands keep growing outside the main knowledge structure
- AI retrieval pulls weak context as if it were trusted memory

This plugin follows one principle:

> A vault becomes smarter through high-signal nodes, explainable links, repeated reuse, and pruning, not through maximum link density.

## Core Workflow

```text
Vault notes
  -> signal extraction
  -> daily / orphan / monthly review packet
  -> optional LLM review
  -> Review Panel
  -> human approval
  -> memory admission or link update
```

The plugin stays in safe mode by default. It generates review packets and records decisions, but it does not automatically write formal `memory/*.md` nodes.

## Features

- Daily dream review: find recent high-signal memory candidates.
- Orphan triage: classify weakly connected graph islands.
- Monthly pruning: review weak links, stale claims, duplicate nodes, and hub candidates.
- Review Panel: inspect candidates in a dashboard and queue.
- Auto Review Schedule: optional daily, weekly, and monthly runs while Obsidian is open.
- OpenAI-compatible model settings.
- Safe decision logging under `memory/dream/review`.

## Review Actions

Each candidate can be marked as:

- `接入 Memory`: strong candidate for formal memory admission
- `补链接`: source note should support or link to an existing memory
- `归入 Hub`: useful material, but better routed through a topic hub first
- `观察`: keep as review material until the signal repeats
- `忽略`: do not connect just to make the graph look denser

## Commands

Open the Obsidian command palette and run:

- `Memory Consolidation Graph: Generate dream review packet`
- `Memory Consolidation Graph: Generate orphan triage packet`
- `Memory Consolidation Graph: Generate monthly prune packet`
- `Memory Consolidation Graph: Open review panel`

## Settings

- Auto Review Schedule
  - Daily review time
  - Weekly orphan review time
  - Monthly prune review time
  - Runs only while Obsidian is open
- Models & API Keys
  - OpenAI API key
  - OpenAI-compatible base URL
  - model selection
- Vault Review
  - memory folder
  - dream inbox folder
  - excluded folders
  - max files and snippets
  - safe mode

## Privacy Boundary

When an API key is enabled, the plugin sends selected note excerpts from the generated review packet to the configured model endpoint. It does not upload the whole vault.

Recommended safeguards before public release:

- show a send-preview modal before remote LLM calls
- support local-only mode
- support path-level deny lists
- warn users that API keys are stored in Obsidian plugin data
- never auto-write formal memory nodes without explicit approval

## Development

```bash
cd projects/obsidian-memory-consolidation-graph
npm install
npm run dev
```

Production build:

```bash
npm run build
```

For local testing, copy these files into a vault plugin folder:

```text
.obsidian/plugins/memory-consolidation-graph/
  manifest.json
  main.js
  styles.css
  assets/
```

## Roadmap

1. Send-preview modal before API requests.
2. Formal memory draft generation after explicit approval.
3. Explainable link editor with relationship types.
4. Evidence level: high / medium / low.
5. Graph metrics: orphan rate, hub candidates, weak links, stale nodes.
6. Provider adapters for OpenAI, Azure, DeepSeek, Google, Anthropic, Ollama, and custom endpoints.
7. Community-ready packaging and documentation.

## Support The Project

If this plugin helps your knowledge work, you can support the project with a coffee.

![Buy me a coffee](assets/buy-me-a-coffee.jpg)

## Connect

Scan the QR code to add me on WeChat and discuss Obsidian memory consolidation, PKM, AI agents, and knowledge graph design.

![WeChat](assets/wechat.jpg)
