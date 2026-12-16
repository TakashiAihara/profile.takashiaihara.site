---
layout: ../layouts/BlogPost.astro
title: How I Develop
description: TakashiAihara's development workflow with parallel AI coding agents
pubDate: 2026-10-15
updatedDate: 2026-12-17
---

I run many Claude Code sessions in parallel and keep myself in the loop only where a human decision matters. Most of the workflow below is backed by tools I built and publish on GitHub.

## The flow of one task

A task starts from my request, goes through a plan, decisions and implementation by Claude Code, is reviewed by AI agents and merged by the session that wrote it, and ends with a retrospective that feeds new rules and follow-up tasks back into the loop.

<pre class="mermaid">
flowchart TD
  req([Me, with a request]) --> task[Task on Kaneo board]
  task --> clone[Own clone via ccx]
  clone --> plan[Plan in markdown]
  plan -->|extract decisions| queue[Decision queue in markdown]
  plan <-->|line comments via MCP channel| me([Me, in akapen])
  queue <-->|answers via MCP channel| me
  plan --> work[Agent works]
  queue -->|decided| work
  work -->|new decision| queue
  me -->|question| qa[Q&A document in markdown]
  qa <-->|answers / line comments via MCP channel| me
  work -.->|approval for irreversible actions| me
  work --> verify[Verify: tests must fail when the code is broken; observe the real effect]
  verify --> pr[Pull request]
  pr --> review[AI review by Devin SWE-2.1 Max]
  pr --> ext[Review on GitHub: CodeRabbit]
  review --> merge[Merge by the session]
  ext --> merge
  merge --> retro[Retrospective]
  retro -->|proposals| fable[Proposal review by Claude Fable]
  fable -->|adopted: new rule / skill / tool| rules[(Rules repository)]
  rules <-.->|periodic cleanup| cleanup[Consolidate and prune rules]
  rules -.-> work
  retro -.->|follow-up tasks| task
  classDef human fill:#dbeafe,stroke:#1d4ed8,color:#1e3a8a
  classDef claude fill:#fde2c4,stroke:#c2410c,color:#7c2d12
  classDef other fill:#dcfce7,stroke:#15803d,color:#14532d
  classDef store fill:#f3f4f6,stroke:#6b7280,color:#374151
  class req,me human
  class task,clone,plan,work,verify,queue,qa,pr,merge,retro,fable,cleanup claude
  class review,ext other
  class rules store
</pre>

<p><span style="background:#dbeafe;border:1px solid #1d4ed8;padding:0 0.4em;color:#17232d">blue</span> is me, <span style="background:#fde2c4;border:1px solid #c2410c;padding:0 0.4em;color:#17232d">orange</span> is Claude Code, its subagents and what they produce, <span style="background:#dcfce7;border:1px solid #15803d;padding:0 0.4em;color:#17232d">green</span> is other AI agents, <span style="background:#f3f4f6;border:1px solid #6b7280;padding:0 0.4em;color:#17232d">gray</span> is a repository.</p>

The same flow as a sequence, with the tools that carry each step today. I give instructions to Claude Code and Devin in parallel from [herdr](https://github.com/herdrdev/herdr), and an AI session merges the pull request after review.

<pre class="mermaid">
sequenceDiagram
  actor Me
  participant CC as Claude Code
  participant DV as Devin
  participant KB as Kaneo board
  participant AK as akapen
  participant RV as AI reviewer
  participant GH as GitHub
  Me->>CC: Instruct, from herdr
  Me->>DV: Instruct in parallel, from herdr
  CC->>KB: Find the project, create a task, attach the session
  DV->>KB: Same, one task per session
  CC->>AK: Publish the plan and the decision queue
  DV->>AK: Add its own decisions to the queue
  Me->>AK: Answer decisions, comment on lines
  AK-->>CC: Pushed through the MCP channel, work goes on at once
  Me->>DV: Tell it that I answered
  CC->>GH: Open a pull request
  CC->>RV: Ask for a review
  RV-->>CC: Review report
  CC->>GH: Address findings and merge
  Me->>CC: Start the retrospective
  CC->>KB: Close the task
</pre>

## Where it is heading

The loop is moving onto a few small protocols, each owned by one tool. Every tool stays replaceable, and everything that needs me ends up in one place.

| Protocol | Tool | What it carries |
|---|---|---|
| Work | [fuda](https://github.com/TakashiAihara/fuda) | Projects, tasks, the frame of each session, a session's own to-dos, the decision queue and reports |
| Implementation and spec | [ccx](https://github.com/TakashiAihara/ccx) | Hides the differences between agents such as Claude Code and Devin: starting and resuming sessions, delivering messages, session transcripts |
| Documents | [akapen](https://github.com/TakashiAihara/akapen) | Line comments on documents, nothing else |
| Notifications and monitoring | A separate service, not built yet | Sends each kind of alert to the right place, such as LINE or Telegram |

- The end goal is to work only through fuda and never read terminal output. herdr is how I watch running agents today, so fuda will also need to stop an agent midway and answer its permission prompts.
- fuda takes over the Kaneo board, the decision queue that lives in akapen today, and each session's to-dos. akapen goes back to line comments on documents.
- [eda](https://github.com/TakashiAihara/eda), my mind map, will become part of fuda so that tasks can be created straight from a map. [cchist](https://github.com/TakashiAihara/cchist) and [cctr](https://github.com/TakashiAihara/cctr), which read session transcripts, move under ccx.
- Some things stay outside the protocols: pull request review stays on GitHub, rules and notes stay in their own repositories, and which agent and model take a task is decided by AI, which then goes ahead without asking me.

<pre class="mermaid">
sequenceDiagram
  actor Me
  participant FU as fuda
  participant BR as Bridge
  participant CX as ccx
  participant CC as Claude Code
  participant DV as Devin
  participant AK as akapen
  participant GH as GitHub
  Me->>FU: Start a task from the web UI
  FU->>BR: Webhook
  BR->>CX: Start a session
  CX->>CC: Start a Claude Code session
  CX->>DV: Or start a Devin session
  CC->>FU: Attach the session to the task
  CC->>FU: Post to-dos and decisions as items
  DV->>FU: Post decisions as items
  Me->>FU: Answer in the web UI, stamped as human
  FU-->>CC: Push the answer through the fuda channel
  FU->>BR: Webhook for an answer meant for Devin
  BR->>CX: Send through the ccx-agent API
  CX-->>DV: Deliver the answer
  CC->>AK: Publish a document
  Me->>AK: Comment on lines
  AK-->>CC: Pushed through the MCP channel
  opt A comment needs a decision
    BR->>FU: Create an item that links back to the document
  end
  CC->>GH: Pull request, AI review, merge
  CC->>FU: Report what the retrospective changed, close the session
  Note over BR,CX: If the session has ended,<br/>the bridge asks ccx<br/>to resume it first
</pre>

### Crossing a boundary

- No tool talks to another directly. fuda is public and only emits generic webhooks. Small bridges in my rules repository connect it to ccx and akapen.
- One task ID and session ID from fuda travel with ccx messages and akapen documents, so a change can be traced across all three.
- The server stamps every answer as human (from the web UI) or agent (from MCP or the CLI). Decision and approval items accept only human answers. It is self-declared and guards against accidents, not against impersonation.
- fuda pushes to an agent only the answers to that agent's own questions.
- Starting and resuming sessions belongs to ccx. Deciding what to work on belongs to me, or to an AI session acting as a project manager.

### Retrospectives in the new shape

<pre class="mermaid">
sequenceDiagram
  actor Me
  participant CC as Session
  participant FK as Forked retrospective
  participant FU as fuda
  participant RR as Rules repository
  loop At every context compaction
    CC->>FK: Fork a retrospective
    FK->>RR: Propose changes through pull requests
    FK->>FU: Leave unfinished items for the parent session
  end
  Me->>CC: Start the session retrospective
  CC->>FU: Check that no decision is waiting
  CC->>RR: New rule, skill or tool through a pull request
  CC->>FU: Report what changed, no reply needed
  CC->>FU: Close the session
</pre>

## One session, one scope

- Each agent session owns exactly one task and works in its own clone of the repository.
- Clones are created by [ccx](https://github.com/TakashiAihara/ccx) as fully independent copies in under a second, so several sessions can check out the same branch without git worktrees.
- Every session is attached to a task on a self-hosted [Kaneo](https://kaneo.app) board through [kaneo-cli](https://github.com/TakashiAihara/kaneo-cli), so I can see which session is working on what, and the next step is recorded before a session leaves.
- When a session wraps up, follow-ups that outlive it become new tasks on the board instead of notes in the chat, so a later session can pick them up.

## Sessions supported by ccx-agent

- A resident [ccx-agent](https://github.com/TakashiAihara/ccx) runs on every machine, takes Claude Code hook events and forwards them to one ccx-center, so a single CLI lists every session on every machine.
- It also stores live transcripts, so a finished session can be searched, or resumed on another machine.
- Idle sessions I opt in are kept warm by the agent, so their prompt cache stays hot while they wait for my answer.

## Humans decide, agents keep moving

- Reversible choices are made by the agent and reported afterwards.
- Irreversible or outward-facing actions wait for my explicit approval.
- Before implementing, the agent writes its plan as markdown and extracts every point that needs my decision into a separate decision queue, so the plan stays a plan and the questions are in one place.
- I review both in [akapen](https://github.com/TakashiAihara/akapen) with line comments: the plan for direction, the decision queue for answers.
- akapen is registered as a Claude Code MCP channel, so each comment is pushed into the running session the moment I write it. The session revises the plan or applies the decision and replies on the thread, so I steer from inside the loop instead of rewriting prompts.
- Decisions that come up during implementation go to the same queue, and the agent keeps working on whatever does not depend on them.
- When I ask a question, the answer goes into a Q&A document in markdown rather than the chat. Follow-ups are line comments on that document, so the answers stay readable later instead of scrolling away.
- Design discussions also happen in markdown reviewed line by line, not in a scrolling chat.

## Rules as code

- Agent behavior lives in a versioned repository: global instructions, task-specific skills, hooks that block known mistakes, and small CLIs.
- Changes to those rules go through pull requests like any other code.

## Every session ends with a retrospective

- When a session's scope is done, it runs a retrospective before closing instead of just stopping.
- The retrospective reads the session itself: my corrections, the comments I left in akapen, and the commands the agent actually ran.
- What went wrong becomes a new rule, a skill or a tool, and what was tedious becomes a candidate for automation. A reviewer agent running on Claude Fable decides which proposals to adopt, and they are merged through pull requests.
- Rules only help while they stay readable, so they are periodically consolidated and pruned: duplicates merged, outdated ones removed, and examples moved out of the always-loaded instructions.
- The next session starts with the improved rules, so the development process itself improves one session at a time.

## Review and verification

- Every pull request gets a review from Devin on SWE-2.1 Max, requested by the session that wrote it, and CodeRabbit reviews it on GitHub.
- The session that wrote the pull request decides what to take from the reviews and merges it. In my own repositories merging is delegated to that session, so it does not wait for my approval. I don't merge myself, and I am pulled in only for decisions.
- Tests are checked with negative controls: the implementation is deliberately broken to confirm the test actually fails.
- When acceptance tests can be written first, implementation is delegated to a smaller model, while the main agent keeps the spec, the tests and the acceptance check.
- "Done" means the effect was observed, not that the code ran.

## Everything leaves a record

- Investigations, setups and abandoned attempts all end as a markdown note merged into a knowledge repository.
- Session history is searchable with [cchist](https://github.com/TakashiAihara/cchist), and commits and pull requests carry a session id so any change can be traced back to the conversation that produced it.

<script type="module">
  import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@11.4.1/dist/mermaid.esm.min.mjs";
  mermaid.initialize({ startOnLoad: true, theme: "neutral" });
</script>
