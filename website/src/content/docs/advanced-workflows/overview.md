---
title: Advanced Workflows Overview
description: Combine the Autotask MCP server with scheduled agents, other connectors and the hosted gateway to build workflows that run on their own.
---

The [Prompt Examples](/autotask-mcp/examples/overview/) show single prompts: you ask a question, the assistant calls a tool or two, and you read the answer. This section goes further. Each guide here is a **workflow**, which is more than a prompt you run once. A workflow usually combines several of these:

- **A schedule.** The work runs on its own (every hour, every weekday morning) instead of when someone remembers to ask.
- **An agent with standing instructions.** You write the instructions once, test them, and reuse them on every run.
- **The hosted gateway.** A scheduled agent runs in the cloud, not on your laptop, so it connects to the Autotask MCP server over HTTP through a gateway rather than through a local stdio process. See [Transports](/autotask-mcp/reference/transports/).
- **Other connectors.** Results go where your team works, for example a Microsoft Teams channel.
- **Writes back to Autotask.** Some workflows update tickets, so they need guardrails: a dry-run first, clear limits on which records they touch, and attribution that shows who (or what) made the change. See [Impersonation](/autotask-mcp/reference/impersonation/).

## Prompt or workflow?

| | Prompt example | Advanced workflow |
|---|---|---|
| **Runs** | When you type it | On a schedule, unattended |
| **Connection** | Any transport (stdio or HTTP) | HTTP through a gateway |
| **Instructions** | One request | A tested set of standing instructions |
| **Output** | An answer in the chat | Changes in Autotask and a message somewhere else |
| **Guardrails** | You see every step | Dry-run first, narrow filters, a summary of every change |

## Before you start

Every guide in this section assumes that:

1. The Autotask MCP server is reachable over HTTP through a gateway, such as WYRE's hosted MCP gateway, and you can add it to Claude as a connector.
2. The Autotask API user behind that connection has the security level the workflow needs. A workflow that only reads needs read access. One that updates tickets needs edit access to tickets.
3. You've tried the workflow's steps as ordinary prompts first, so you know what the tools return for your Autotask instance.

## Workflows

- [Scheduled ticket triage](/autotask-mcp/advanced-workflows/scheduled-ticket-triage/): a Claude-managed scheduled agent that classifies new tickets by priority, moves them to In Progress, and posts a summary to a Microsoft Teams channel. No servers and no code.
