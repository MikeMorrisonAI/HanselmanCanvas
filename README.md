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

## Optional capabilities

Open **Optional capabilities** to enable GitHub changes. The switch is off when a canvas instance starts and is not saved across extension restarts. Each operation requires confirmation in the canvas and in the host's confirmation dialog. If the host does not support confirmation, the operation is refused. Turning the switch off invalidates pending confirmations; it cannot cancel a request already in flight.

- **Issues and pull requests:** use the buttons on each repository tile to list open items, create a new item, edit its title and body, or close it.
- **Assigned issues & reviews:** use the button under “waiting on you” to open the assigned issues and review requests included in that count.
- **Review requests:** the **Reviews** tab lists individual requests. Open one to read its description, follow its GitHub link to inspect the changes and discussion, and submit a comment, approval, or change request.

GitHub enforces the active account's repository permissions. Item changes or a new PR head require reopening the item before submitting. If a result is uncertain, check GitHub before retrying. Multi-model reviews are not currently available.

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
