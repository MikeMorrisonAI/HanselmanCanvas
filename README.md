# HanselmanCanvas

A personal GitHub portfolio dashboard for the GitHub Copilot App. It presents repositories as a filterable card wall with open-work counts, review requests, recent activity, and local “caught up” markers.

This independent project was inspired by Scott Hanselman's video, [Folks are sleeping on GitHub Copilot App with Canvases and Multi-model Reviews plus LOCAL AI](https://www.youtube.com/watch?v=l9jMXGM3Lq0&t=1s). It is not affiliated with or endorsed by Scott Hanselman or GitHub.

## What it shows

- Repositories visible to the active GitHub CLI account, including owned, collaborator, and organization-member repositories.
- Open issue and pull-request counts, issues assigned to you, and pull requests with review requested from you.
- Recent repository, issue, and pull-request activity, with search, time filters, sorting, wall/compact layouts, and archive filters.
- A repository address beneath each card title, and a light/dark theme switch beneath the dashboard subtitle. The theme choice is saved locally.
- A “Caught up” control. Its timestamps are stored locally under `$COPILOT_HOME/extensions/hanselman-canvas/artifacts/`; they are not written to GitHub.
- An optional Ollama status indicator. It checks `http://127.0.0.1:11434/api/tags` and lists the number of locally installed models when available.

The dashboard only reads repository data from GitHub. It does not create, edit, or close GitHub issues or pull requests. The Reviews view shows GitHub review requests; it does not run multi-model reviews.

## Requirements

- A GitHub Copilot App/runtime version that supports extension canvases.
- [GitHub CLI](https://cli.github.com/) installed and authenticated as the account whose repositories you want to see. The extension uses the active `gh` account and its existing credentials; it does not store a token.
- Access to the repositories through that account. GitHub API permissions and rate limits apply.
- Ollama is optional; the dashboard works without it.

## Install

### Use this repository as a project extension

Clone the repository and open its folder in the Copilot App:

```powershell
gh repo clone MikeMorrisonAI/HanselmanCanvas
```

The canvas is under `.github/extensions/hanselman-canvas/`. The project must be trusted and extension loading enabled.

### Install as a personal extension

Copy `.github/extensions/hanselman-canvas/` into your Copilot extensions directory:

```powershell
gh repo clone MikeMorrisonAI/HanselmanCanvas
New-Item -ItemType Directory -Force "$HOME\.copilot\extensions" | Out-Null
Copy-Item -Recurse ".\HanselmanCanvas\.github\extensions\hanselman-canvas" "$HOME\.copilot\extensions\hanselman-canvas"
```

On macOS/Linux, the equivalent personal extensions directory is `~/.copilot/extensions/`.

### Add it to another project

Copy `.github/extensions/hanselman-canvas/` into the target project at `.github/extensions/hanselman-canvas/`, then open that project in the Copilot App and allow its extensions if prompted.

After installing, reload extensions or restart the Copilot session. Open the **GitHub Portfolio** canvas. No `npm install` is needed; the Copilot runtime resolves `@microsoft/copilot-sdk`.

## Authentication

Sign in to GitHub CLI if needed:

```powershell
gh auth login --hostname github.com
gh auth status
```

The account shown by `gh auth status` is the account the dashboard reads. To change accounts, use GitHub CLI's normal account-switching flow before refreshing the canvas.

## License

MIT. See [LICENSE](LICENSE).
