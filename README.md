# ODC Nexus Desktop

**Multi-agent support and loops on your own computer.** A team of AI agents works on your project with
tools, pass after pass, on local models first.

[Highlights](#highlights) · [Install](#install) · [First loop](#your-first-loop) · [Models](#models) · [All twenty teams](#all-twenty-teams) · [Safety](#safety-and-your-data) · [Questions](#questions) · [More](#more)

![ODC Nexus with the Website Builder tree: the agents in the middle, the loop settings on the right](docs/odc-nexus.png)

## Highlights

| Feature | What it means |
|---|---|
| **Multi-agent support** | Agents work together as a tree: who does what, and in which order. Twenty trees are ready to use. Change them or build your own. |
| **Loops** | Give the team a goal. Each pass plans, works, runs the checks, and sums up. The next one goes on from there. |
| **Tools** | Agents read and change files, run tests and commands, and look things up on the web, as far as you allow it and their model can. |
| **Local first** | Models on your own computer are found by themselves. Online services run only where you choose them. |
| **Chat** | Write to any agent. It can hand your request down to its sub-agents and bring back one report. |
| **Workspace** | Boards, build plans, git, automation, skills, and usage numbers are built in. |
| **Portable** | No installer and no account: one folder, which you can copy or delete. |

## Install

| | Windows | Linux |
|---|---|---|
| **You need** | Windows 10 or 11, 64-bit | a 64-bit system with a graphical desktop |
| **You get** | a finished program | the source, or a finished program |

### Windows

1. Download the Windows zip from [Releases](https://github.com/mordzerat/odc-nexus/releases/latest) and unzip it
   into a folder you can write to, not `Program Files`.
2. Start `ODCNexus.exe`. The program is not signed, so Windows may warn you the first time: choose
   **More info**, then **Run anyway**.

### Linux

From the source, with Git and [Node.js](https://nodejs.org) 22.12 or newer:

```sh
git clone https://github.com/mordzerat/odc-nexus.git
cd odc-nexus/apps/nexus
npm ci
npm start
```

The first start also downloads Electron, the program ODC runs in (about 125 MB). After that,
`npm start` in the same folder is enough.

Without Git and Node.js, download the Linux zip from
[Releases](https://github.com/mordzerat/odc-nexus/releases/latest), unzip it, and start `./ODCNexus` in
its folder.

<details>
<summary>It does not start?</summary>

- **"error while loading shared libraries"**: small Linux systems lack two libraries. On Ubuntu 24.04,
  `sudo apt update && sudo apt install libnss3 libasound2t64` adds them.
- **"SUID sandbox helper … is not configured correctly"**: Ubuntu 23.10 and newer want your permission
  for the protection around the window. Give it in the folder of `ODCNexus`. If you run the source, that
  folder is `node_modules/electron/dist`, and you do it again after every `npm ci`.

  ```sh
  sudo chown root:root chrome-sandbox
  sudo chmod 4755 chrome-sandbox
  ```

</details>

Tested on Ubuntu 24.04 under Windows (WSL).

## Your first loop

1. Press **Find local models** and choose one.
2. Open a project folder.
3. Choose a tree (Alt+R), your team of agents.
4. In the **Loop** tab, write a goal and choose what the agents may do: *Text only*, *Read files*, or
   *Edit + run*. Only the last one creates files.
5. Press **Run loop**. **Stop** ends it at once. After the last pass, **Continue** adds more.

## Models

| | Runs on | What agents can use in a loop |
|---|---|---|
| **[Strata](https://github.com/Niko1221/Strata)** (recommended) | your computer | the web, files, and commands, with Strata's own tools |
| Ollama, LM Studio, llama.cpp, vLLM, Jan | your computer | files, tests, and scripts, if the model supports tool calls |
| Claude Code, Codex | their online services | their own tools |

Strata is free and open source, for Windows and Linux. The default is always a local model, never an
online service. One loop can also mix them, with each agent on its own.

## All twenty teams

<details>
<summary>Show the list</summary>

| Tree | What a loop makes |
|---|---|
| Recursive Self-Improvement | one measured improvement per pass; a change that does not win is undone |
| Code & Debug | a feature or a fix with tests, until they pass |
| Website Builder | a static website and a check that runs after every pass |
| Game Maker | a small browser game with tested rules |
| Money Scenarios | a calculation from your numbers with best, expected, and worst case; no advice |
| Story & Novel Writer | world, plot, and one chapter per pass |
| Blog Article | one article with named sources |
| News Report | a report that separates confirmed from claimed |
| Research | a report on a question, with sources and open points |
| Business Ideas | business ideas from real customer problems, ranked by evidence |
| Marketing Campaign | audience, message, and finished texts, improved with your real results |
| Product Design | a product from its needs to a prototype you can click through |
| Social Media | a calendar with finished posts, which you publish |
| YouTube Videos | one video per pass: script, titles, thumbnail idea; you film it |
| Knowledge Base | linked pages from the documents you put in `kb/sources/` |
| Learn Anything | one lesson per pass, fitted to the answers you gave |
| Weekly Planner | a plan for the week, adjusted to what you report |
| Idea to Action | small steps from an idea, one worked out per pass |
| Debate | the strongest case for both sides, and what it settles |
| Agent Builder | instructions for an AI agent, tried on test cases |

</details>

## Safety and your data

- Nothing goes out until you press **Send**, **Delegate**, or **Run loop**, or switch on a trigger.
- What ODC itself sends is checked for keys and local paths first. What Claude Code, Codex, Strata, or
  git send is **not** filtered by ODC.
- Boards, settings, and usage numbers stay in the app's own `data` folder.
- An agent that may edit files and run commands works with your rights, and the limits in the app are
  not a sandbox. Use it on projects you trust and keep under version control.

## Questions

**Does my work leave my computer?**
Not with a local model, unless agents look something up on the web or you push with git.

**What does it cost?**
ODC is free, and so is Strata. Claude Code, Codex, and other online services have their own prices.

**When is a loop finished?**
After its passes, when you press **Stop**, or when you are content. An agent saying "done" proves
nothing: ODC runs the tests itself, and only you mark a goal as met.

**Is there a Mac version?**
No, and none is planned.

## More

| Document | What is in it |
|---|---|
| [Full guide](apps/nexus/README.md) | every feature, loops step by step, building it yourself, known limits |
| [App security](apps/nexus/SECURITY.md) | what agents may do, what is filtered and what is not |
| [Reporting a security problem](SECURITY.md) | how to tell the owner privately |
| [Contributing](CONTRIBUTING.md) | how to help, and the agreement that goes with it |
| [Foundation](FOUNDATION.MD) and [handover](apps/nexus/HANDOVER.md) | decisions and the state of the work, for developers |

## License

Copyright (C) 2026 mordzerat. ODC Nexus is free software under the
[GNU Affero General Public License, version 3](LICENSE). You may use, change, and pass it on. If you
give a changed version to others, or run one for them over a network, you must offer them its source
under the same license. The name and the logo are not part of the license; [NOTICE.md](NOTICE.md) has
the details.
