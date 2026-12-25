# Contributing to ODC Nexus

Help is welcome: bug reports, ideas, texts, and code.

## Before your first change

1. Read the [contributor agreement](CONTRIBUTOR-AGREEMENT.md). In short: what you contribute belongs
   to ODC Nexus for good and cannot be taken back. You are named as a contributor, and you may keep
   using your own work in any way you like.
2. Add your line to [CONTRIBUTORS.md](CONTRIBUTORS.md) in your first pull request. It is your
   signature; without it a change cannot be accepted, and the check "Signature" stays red.

For a larger change, open an issue first, so that nobody works for nothing.

## Set up and check

You need Node.js 22.12 or newer.

```
git config core.hooksPath scripts/hooks
cd apps/nexus
npm install
npm start
```

The first line makes git run all checks before every commit. You can run them yourself with
`npm run verify`, and for changes to the window also `npm run smoke`.

GitHub runs both on Windows and Linux for every pull request. For your first one it waits until the
owner allows it.

## What a change needs

- It follows [AGENTS.md](AGENTS.md): every function has its specification block, everything the app
  sends goes through the filter, and nothing is written outside the app's folder.
- It covers one topic, and the pull request says what changes for the user.
- It contains no passwords, keys, private addresses, or folders of your computer, and no pictures of
  other products.
- Parts from someone else are named with their source and license, and so are parts an AI tool wrote.

Code counts only in a pull request. Please do not post code in issues or comments; it cannot be used
from there.

## Security problems

Do not open an issue. [SECURITY.md](SECURITY.md) says how to report them privately.
