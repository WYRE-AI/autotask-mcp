---
title: Scheduled Ticket Triage
description: Build a Claude-managed scheduled agent that classifies new Autotask tickets by priority, advances them to In Progress, and posts a summary to Slack, with no servers and no code.
---

This guide builds a scheduled agent that runs every hour in Claude's cloud. On each run it:

1. Finds tickets that are still **New**.
2. Reads each one and picks a priority for it.
3. Sets that priority and moves the ticket to **In Progress**.
4. Posts a summary of what it changed (and what it skipped) to a Slack channel.

You don't run a server or write code. The agent is a Claude **scheduled task** with written instructions, and it uses two connectors: the Autotask MCP server (through the hosted gateway) and Slack.

:::caution[This workflow writes to Autotask]
The agent changes the priority and status of real tickets. Follow [Step 4](#step-4-run-it-in-dry-run-mode) and run it in dry-run mode until its summaries match what your service desk would have done.
:::

## How it fits together

```text
Claude scheduled task (cloud, hourly)
  ├── Autotask connector ──► MCP gateway ──► Autotask MCP server (HTTP) ──► Autotask REST API
  └── Slack connector    ──► #service-desk channel
```

A scheduled task runs in Anthropic's cloud, not on your computer. It can't start a local stdio server, so it reaches Autotask through a remote connector: an HTTPS URL served by an MCP gateway in front of the server's [HTTP transport](/autotask-mcp/reference/transports/). In gateway mode the gateway supplies the Autotask credentials on each request, so none are stored in the task.

## Prerequisites

### Claude

- A Claude plan that includes cloud scheduled tasks (Pro, Max, Team or Enterprise at the time of writing; check Anthropic's [scheduled tasks docs](https://code.claude.com/docs/en/routines) for the current list).
- On Team and Enterprise, an owner must have turned scheduled tasks on under **Organization settings → Capabilities**.

### The Autotask connector

1. Connect Autotask to an MCP gateway that runs this server in [gateway mode](https://github.com/WYRE-AI/autotask-mcp#gateway-mode), such as WYRE's hosted gateway, and copy the connection's MCP URL.
2. Add that URL to Claude as a custom connector: **Customize → Connectors → + Add → Add custom connector**, then follow the sign-in prompts. On Team and Enterprise plans an owner adds it under **Organization settings → Connectors**, and each member then connects it from **Customize → Connectors**. See Anthropic's guide to [custom connectors](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp).
3. In a normal Claude chat, check that it works:
   > "List the Autotask ticket statuses and priorities."

   You should get back your instance's status and priority picklists. Note the exact labels for **New**, **In Progress** and each priority. The agent looks them up by label on every run, so it needs to know what they're called in your instance.

The Autotask API user behind the connection needs permission to read tickets and to edit ticket status and priority.

### The Slack connector

Connect Anthropic's **Slack** connector (the Claude app has to be installed in your Slack workspace first; see Anthropic's [Slack connector docs](https://claude.com/docs/connectors/slack)). Pick or create a channel for the summaries, for example `#service-desk`, and check from a chat that Claude can post to it:

> "Post 'triage agent test' to #service-desk in Slack."

## Step 1: Try the triage as a prompt

Before you schedule anything, run the job once by hand so you can see how the tools behave on your data:

> "Find Autotask tickets with status New created in the last 24 hours. For each one, read the details and tell me what priority you'd give it and why. Don't change anything."

If the reasoning looks wrong, fix the rules in the instructions below before you go further.

## Step 2: Write the agent's instructions

A scheduled task gets no follow-up questions, so the instructions must be complete on their own. Copy this and change the parts in **`<angle brackets>`**:

```text
MODE: DRY RUN
(While MODE is DRY RUN, do not call autotask_update_ticket. Do everything
else, and report what you WOULD have changed.)

You triage new Autotask tickets. Follow these steps exactly.

1. Look up picklist IDs. Never hard-code or guess them.
   - Call autotask_list_ticket_statuses. Find the IDs whose labels are
     exactly "<New>" and "<In Progress>".
   - Call autotask_list_ticket_priorities. Find the IDs for "<Critical>",
     "<High>", "<Medium>" and "<Low>".
   - If any of these labels is missing, stop, change nothing, and post
     the problem to Slack.

2. Find new tickets.
   - Call autotask_search_tickets with status = the New status ID,
     createdAfter = 24 hours ago (ISO date), and pageSize = 50.
   - <Optional: also set queueID to limit this to one queue. Get the ID
     from autotask_list_queues by its label "<Service Desk>".>
   - Handle at most 25 tickets per run. If there are more, triage the
     oldest 25 and say how many are left in the summary.

3. For each ticket:
   a. Call autotask_get_ticket_details with the ticketID.
   b. If its status is no longer New (someone has picked it up, or it
      is already In Progress or later), skip it and record why.
   c. Choose a priority using these rules:
      - Critical: <a whole site or all users are down; security incident;
        server or line-of-business system down>
      - High: <several users affected, or one user completely unable to
        work; deadline today>
      - Medium: <one user affected with a workaround; degraded service>
      - Low: <questions, how-to requests, new-starter or cosmetic requests>
      When unsure, choose the lower priority and mark the ticket as
      "needs review" in the summary.
   d. If MODE is LIVE, call autotask_update_ticket once with
      ticketId, priority = the chosen priority ID, and
      status = the In Progress status ID. Change no other field.
   e. Record: ticket number, title, company, old priority,
      new priority, a one-line reason, and whether it was updated,
      skipped or failed (with the error text).

4. Post one message to the Slack channel <#service-desk> using the
   format below. Post it even if there were no new tickets.

Rules:
- Only touch tickets that are New. Never change a ticket that is
  already In Progress, Waiting, or Complete.
- Never create, delete, complete or merge tickets, add notes, or
  change assignment, queue, due date or any other field.
- If a tool returns a rate-limit error (error_type "rate_limited"),
  stop making Autotask calls, post what you have so far with a
  "stopped early: rate limited" line, and end the run. Do not retry.
- If a tool returns a permission error, record it for that ticket,
  don't retry, and carry on with the next ticket.
```

### Slack summary format

Add this to the end of the instructions so every summary looks the same:

```text
Slack message format:

*Ticket triage: <date and time of run>* (<DRY RUN or LIVE>)
New tickets found: <n> | Updated: <n> | Skipped: <n> | Failed: <n>

*Triaged*
• <ticket number> | <title> | <company>
  Priority: <old> → <new>. <one-line reason> <"(needs review)" if unsure>

*Skipped*
• <ticket number>: <reason, e.g. "no longer New">

*Failed*
• <ticket number>: <error text>

Leave out any section that is empty. If nothing was found, post only
the header line and "No new tickets."
```

## Step 3: Create the scheduled task

1. Open [claude.ai/code/routines](https://claude.ai/code/routines) and click **New task**. (In the Claude desktop app: **Code** tab → **Scheduled** → **New task**, then choose to create it from the web. In Claude Code you can also start one with `/schedule`.)
2. **Name:** `Autotask ticket triage`.
3. **Instructions:** paste the instructions from Step 2, including the Slack format.
4. **Trigger:** choose **Schedule** and pick **Hourly**. Cloud scheduled tasks run at most once an hour.
5. **Repository:** leave it empty. This task doesn't need any code, and without a repository it runs as a scheduled task for claude.ai chat.
6. **Advanced settings → Connectors:** every connector you've connected is included by default. Remove all of them except Autotask and Slack, so the agent can't reach anything else.
7. Save the task.

Scheduled tasks belong to your own Claude account and run as you. Autotask writes go through the API user behind your connection, and Slack posts appear as your Slack account.

## Step 4: Run it in dry-run mode

With `MODE: DRY RUN` at the top of the instructions, the agent reads tickets and posts what it **would** change, but makes no updates.

As an extra guard while you test, open the Autotask connector under **Customize → Connectors** and set `autotask_update_ticket` to **Blocked** in its tool permissions. Anthropic's docs don't yet say whether these settings apply to unattended scheduled runs, so treat this as a second layer and rely on the dry-run instructions first.

1. Use **Run now** on the task to start a run straight away.
2. Open the run's session and check the tool calls: it should look up the picklists, call `autotask_search_tickets` with the New status ID, and call `autotask_get_ticket_details` once per ticket.
3. Check the Slack summary. Would your service desk agree with each priority?
4. Leave it in dry-run mode for a few days and tune the priority rules until you rarely disagree.

## Step 5: Go live

1. Change the first line of the instructions to `MODE: LIVE`.
2. Set `autotask_update_ticket` back to **Always allow** (if you blocked it). A tool set to **Needs approval** makes an unattended run wait for someone to answer the prompt in the run's session.
3. Use **Run now** once and check in Autotask that the updated tickets have the right priority and are In Progress.

## Who the changes are attributed to

By default every write runs as the Autotask API user, so ticket history shows the API user made the change. Your options:

- **Leave it as the API user.** Simplest, and the Slack summary records what the agent did.
- **Acting-user impersonation.** If your gateway connection has "post writes as the signed-in person" turned on, writes are attributed to the Autotask resource whose email matches the Claude account that owns the task. It's best-effort and falls back to the API user. See [Impersonation](/autotask-mcp/reference/impersonation/) for the security-level settings Autotask needs.

Either way, use an API user whose security level allows only what this workflow needs: read tickets, edit ticket status and priority.

## Troubleshooting

### The summary says "No new tickets" but there are some

- Check the status label in the instructions matches your instance exactly. Run `autotask_list_ticket_statuses` in a chat to see the labels.
- The search only covers tickets created in the last 24 hours. Older tickets that are still New are ignored. Widen `createdAfter` if you want them.
- If you set a `queueID` filter, check the ticket is in that queue.

### Rate limits

Autotask allows about 10,000 API requests per hour across **all** integrations on your instance. One run makes roughly 3 + 2 × (tickets found) calls, so an hourly run is far below that. If the run reports `error_type: "rate_limited"`, another integration is probably using most of the quota. The server tells the agent not to retry, and the instructions above make it stop early and post what it has. Lower the per-run cap or move the schedule away from busy times. See the README's [Rate Limits](https://github.com/WYRE-AI/autotask-mcp#rate-limits) section.

Claude's own limits on scheduled runs are hourly and per account. An hourly task is well within them.

### Permission errors on update

- **The API user can't edit tickets.** Raise its security level for tickets, or use a different API user for this connection.
- **Impersonation refused.** With acting-user impersonation on, the resource matched to your email may not be allowed to edit tickets or to be impersonated. The server retries once as the API user. See [Impersonation](/autotask-mcp/reference/impersonation/).
- **The picklist ID is invalid.** Statuses and priorities can be inactive or restricted by workflow rules. Check the labels in the instructions match active values.

### The run stopped and is waiting

A run pauses when a tool needs approval. Open the run's session and answer the prompt, then change that tool's permission to **Always allow** or **Blocked** so later runs don't wait.

### Slack summary missing

Check that the Slack connector is still connected, that it's in the task's connector list, and that your Slack account can post in the channel. Run the Slack test prompt from [Prerequisites](#the-slack-connector) in a chat.
