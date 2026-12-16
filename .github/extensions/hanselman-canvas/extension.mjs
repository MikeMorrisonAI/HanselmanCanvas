import { createServer } from "node:http";
import { execFile } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { createCanvas, joinSession } from "@microsoft/copilot-sdk/extension";
import manifest from "./extension.json" with { type: "json" };

const execFileAsync = promisify(execFile);
const instances = new Map();
const [declaration] = manifest.canvases;
const caughtUpPath = join(
    process.env.COPILOT_HOME || join(homedir(), ".copilot"),
    "extensions",
    "hanselman-canvas",
    "artifacts",
    "caught-up.json",
);

async function run(command, args) {
    const { stdout } = await execFileAsync(command, args, {
        timeout: 30000,
        windowsHide: true,
        maxBuffer: 8 * 1024 * 1024,
    });
    return stdout.trim();
}

async function queryRepositories(login) {
    const query = `query($login: String!, $after: String) {
      viewer {
        repositories(
          first: 100,
          affiliations: [OWNER, COLLABORATOR, ORGANIZATION_MEMBER],
          orderBy: {field: PUSHED_AT, direction: DESC},
          after: $after
        ) {
          nodes {
            nameWithOwner
            url
            description
            isArchived
            isFork
            createdAt
            pushedAt
            openIssues: issues(states: OPEN) { totalCount }
            openPullRequests: pullRequests(states: OPEN) { totalCount }
            assignedIssues: issues(states: OPEN, filterBy: {assignee: $login}) { totalCount }
            recentIssue: issues(states: OPEN, first: 1, orderBy: {field: UPDATED_AT, direction: DESC}) {
              nodes { number title url updatedAt author { login } }
            }
            recentPullRequest: pullRequests(states: OPEN, first: 1, orderBy: {field: UPDATED_AT, direction: DESC}) {
              nodes { number title url updatedAt author { login } reviewDecision }
            }
          }
          pageInfo { hasNextPage endCursor }
        }
      }
    }`;
    const repositories = [];
    let cursor;

    do {
        const args = ["api", "graphql", "-f", `query=${query}`, "-f", `login=${login}`];
        if (cursor) args.push("-f", `after=${cursor}`);
        const result = JSON.parse(await run("gh", args));
        if (result.errors?.length) {
            throw new Error(result.errors.map((error) => error.message).join("; "));
        }
        const page = result.data.viewer.repositories;
        repositories.push(...page.nodes);
        cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : undefined;
    } while (cursor);

    return repositories;
}

async function searchItems(searchQuery) {
    const query = `query($q: String!, $after: String) {
      search(query: $q, type: ISSUE, first: 100, after: $after) {
        issueCount
        pageInfo { hasNextPage endCursor }
        nodes {
          ... on Issue {
            number title url updatedAt author { login } repository { nameWithOwner }
          }
          ... on PullRequest {
            number title url updatedAt author { login } repository { nameWithOwner } reviewDecision
          }
        }
      }
    }`;
    const items = [];
    let cursor;

    do {
        const args = ["api", "graphql", "-f", `query=${query}`, "-f", `q=${searchQuery}`];
        if (cursor) args.push("-f", `after=${cursor}`);
        const result = JSON.parse(await run("gh", args));
        if (result.errors?.length) {
            throw new Error(result.errors.map((error) => error.message).join("; "));
        }
        const page = result.data.search;
        items.push(...page.nodes);
        cursor = page.pageInfo.hasNextPage ? page.pageInfo.endCursor : undefined;
        if (items.length >= 1000 && cursor) break;
    } while (cursor);

    return items;
}

async function getLocalModels() {
    try {
        const response = await fetch("http://127.0.0.1:11434/api/tags", {
            signal: AbortSignal.timeout(1500),
        });
        if (!response.ok) {
            return { available: false, detail: `Ollama returned HTTP ${response.status}.`, models: [] };
        }
        const data = await response.json();
        return {
            available: true,
            models: Array.isArray(data.models) ? data.models.map((model) => model.name) : [],
        };
    } catch (error) {
        return { available: false, detail: error.message, models: [] };
    }
}

function latestActivity(repository, assignedIssues, reviewRequests) {
    const candidates = [
        repository.recentIssue.nodes[0] && { ...repository.recentIssue.nodes[0], kind: "Issue" },
        repository.recentPullRequest.nodes[0] && { ...repository.recentPullRequest.nodes[0], kind: "Pull request" },
        ...assignedIssues.map((item) => ({
            ...item,
            kind: "Assigned issue",
        })),
        ...reviewRequests.map((item) => ({
            ...item,
            kind: "Review requested",
        })),
    ].filter(Boolean);
    candidates.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    const latest = candidates[0];
    const timestamps = [repository.pushedAt, latest?.updatedAt].filter(Boolean).map(Date.parse);
    return {
        activityAt: timestamps.length ? new Date(Math.max(...timestamps)).toISOString() : repository.createdAt,
        latest,
        botActivity: Boolean(latest?.author?.login?.endsWith("[bot]")),
    };
}

async function readCaughtUp() {
    try {
        return JSON.parse(await readFile(caughtUpPath, "utf8"));
    } catch (error) {
        if (error.code === "ENOENT") return {};
        throw error;
    }
}

async function writeCaughtUp(data) {
    await mkdir(dirname(caughtUpPath), { recursive: true });
    const temporaryPath = `${caughtUpPath}.${process.pid}.tmp`;
    await writeFile(temporaryPath, JSON.stringify(data, null, 2), "utf8");
    await rename(temporaryPath, caughtUpPath);
}

async function refreshDashboard(entry) {
    try {
        const login = (await run("gh", ["api", "user", "--jq", ".login"])).trim();
        const [rawRepositories, assignedItems, reviewItems, caughtUp, localModels] = await Promise.all([
            queryRepositories(login),
            searchItems(`is:open is:issue assignee:${login}`),
            searchItems(`is:open is:pr review-requested:${login}`),
            readCaughtUp(),
            getLocalModels(),
        ]);
        const userCaughtUp = caughtUp[login] || {};
        userCaughtUp._firstSeen ||= {};
        let initialized = false;

        const repositories = rawRepositories.map((repository) => {
            const name = repository.nameWithOwner.toLowerCase();
            const assigned = assignedItems.filter((item) => item.repository.nameWithOwner.toLowerCase() === name);
            const reviews = reviewItems.filter((item) => item.repository.nameWithOwner.toLowerCase() === name);
            const activity = latestActivity(repository, assigned, reviews);
            if (!userCaughtUp[name]) {
                userCaughtUp[name] = activity.activityAt;
                initialized = true;
            }
            if (!userCaughtUp._firstSeen[name]) {
                userCaughtUp._firstSeen[name] = new Date().toISOString();
                initialized = true;
            }
            return {
                name: repository.nameWithOwner,
                url: repository.url,
                description: repository.description || "",
                archived: repository.isArchived,
                fork: repository.isFork,
                createdAt: repository.createdAt,
                pushedAt: repository.pushedAt,
                firstSeenAt: userCaughtUp._firstSeen[name],
                openIssues: repository.openIssues.totalCount,
                openPullRequests: repository.openPullRequests.totalCount,
                needsYou: repository.assignedIssues.totalCount + reviews.length,
                reviewRequests: reviews.length,
                latest: activity.latest,
                activityAt: activity.activityAt,
                botActivity: activity.botActivity,
                caughtUpAt: userCaughtUp[name],
            };
        });

        if (initialized) {
            caughtUp[login] = userCaughtUp;
            await writeCaughtUp(caughtUp);
        }
        entry.status = {
            available: true,
            login,
            repositories,
            localModels,
            needsYouCount: repositories.reduce((sum, repository) => sum + repository.needsYou, 0),
            activeCount: repositories.filter((repository) =>
                !repository.archived && (repository.openIssues || repository.openPullRequests),
            ).length,
            updatedAt: new Date().toISOString(),
        };
    } catch (error) {
        entry.status = {
            available: false,
            detail: error.message,
            updatedAt: new Date().toISOString(),
        };
    }
    return entry.status;
}

async function markCaughtUp(entry, repositoryNameToMark) {
    const repository = entry.status.repositories?.find((item) =>
        item.name.toLowerCase() === repositoryNameToMark.toLowerCase(),
    );
    if (!repository) {
        throw new Error(`Repository "${repositoryNameToMark}" was not found in the loaded GitHub repositories.`);
    }
    const caughtUp = await readCaughtUp();
    const accountState = caughtUp[entry.status.login] || {};
    accountState[repository.name.toLowerCase()] = new Date().toISOString();
    caughtUp[entry.status.login] = accountState;
    await writeCaughtUp(caughtUp);
    repository.caughtUpAt = accountState[repository.name.toLowerCase()];
    return entry.status;
}

function sendJson(response, statusCode, data) {
    response.writeHead(statusCode, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store",
    });
    response.end(JSON.stringify(data));
}

function readRequestBody(request) {
    return new Promise((resolve, reject) => {
        let body = "";
        request.setEncoding("utf8");
        request.on("data", (chunk) => {
            body += chunk;
            if (body.length > 4096) {
                reject(new Error("Request body is too large."));
                request.destroy();
            }
        });
        request.on("end", () => {
            try {
                resolve(JSON.parse(body));
            } catch {
                reject(new Error("Request body must be valid JSON."));
            }
        });
        request.on("error", reject);
    });
}

function renderHtml() {
    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <meta name="color-scheme" content="dark" />
    <title>GitHub portfolio</title>
    <style>
      :root { --status-bar-color: #321b30; }
      * { box-sizing: border-box; }
      body {
        margin: 0; min-height: 100vh; padding: 0 28px 36px;
        background: #321b30; color: #f5eaf2;
        font-family: var(--font-sans, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
        font-size: 14px; line-height: 1.45;
      }
      button, input, select { font: inherit; color: inherit; }
      button, select {
        border: 1px solid #70556c; border-radius: 9px; background: transparent;
        padding: 9px 13px; cursor: pointer; white-space: nowrap;
      }
      button:hover, select:hover { background: #49304a; }
      button:focus-visible, input:focus-visible, select:focus-visible, a:focus-visible {
        outline: 2px solid #aebeff; outline-offset: 2px;
      }
      a { color: #c2ceff; text-decoration: none; }
      a:hover { text-decoration: underline; }
      .topbar {
        min-height: 78px; display: flex; align-items: center; gap: 20px;
        border-bottom: 1px solid #684b63; margin: 0 -28px 28px; padding: 12px 40px;
      }
      .brand { display: flex; align-items: center; gap: 13px; min-width: 230px; }
      .logo {
        display: grid; place-items: center; width: 48px; height: 48px;
        border: 1px solid #846d81; border-radius: 13px; font-size: 20px; font-weight: 700;
      }
      .brand h1 { margin: 0; font-size: 21px; line-height: 1.2; }
      .brand p { margin: 2px 0 0; color: #c4b1c1; }
      .account {
        margin-left: auto; border: 1px solid #70556c; border-radius: 20px;
        padding: 5px 12px; color: #d7c6d4;
      }
      .updated { color: #c4b1c1; white-space: nowrap; }
      .nav { display: flex; align-items: center; gap: 5px; }
      .nav button { border-color: transparent; padding: 10px 15px; font-size: 15px; }
      .nav button.selected { background: #51425f; color: #c6d1ff; }
      main { max-width: 1680px; margin: 0 auto; }
      .eyebrow { color: #aebeff; font-size: 12px; font-weight: 700; letter-spacing: .08em; text-transform: uppercase; }
      .intro { display: flex; align-items: flex-end; justify-content: space-between; gap: 18px; margin-bottom: 20px; }
      .intro h2 { margin: 8px 0 10px; font-size: clamp(26px, 3vw, 40px); line-height: 1.15; }
      .intro p { margin: 0; color: #c8b7c8; }
      .primary { background: #50415e; border-color: #756588; }
      .summary { color: #d3c4d2; margin: 22px 0 16px; }
      .toolbar, .subtoolbar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
      .toolbar { margin: 16px 0 14px; }
      .subtoolbar { justify-content: space-between; margin-bottom: 8px; }
      .search { flex: 1 1 350px; min-width: 200px; }
      input {
        width: 100%; border: 1px solid #70556c; border-radius: 9px;
        background: #3a2438; padding: 11px 14px;
      }
      input::placeholder { color: #c4b1c1; }
      .filters, .periods, .viewmodes, .sorters { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; }
      .selected { border-color: #aebeff !important; color: #c6d1ff; box-shadow: inset 0 0 0 1px #aebeff; }
      .sorters { color: #c4b1c1; }
      .sorters select { background: #3a2438; }
      .snapshot { color: #c4b1c1; font-size: 12px; margin: 7px 0 18px; }
      .repo-grid { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
      .repo-grid.compact { grid-template-columns: 1fr; gap: 8px; }
      .card {
        min-width: 0; border: 1px solid #70556c; border-top: 3px solid #aebeff;
        border-radius: 10px; background: #3b2439; padding: 16px 18px 14px;
      }
      .card-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; }
      .card h3 { margin: 0; font-size: 17px; overflow-wrap: anywhere; }
      .card-sub { margin-top: 4px; color: #c4b1c1; font-size: 12px; }
      .badge { flex: 0 0 auto; padding: 3px 9px; border: 1px solid #8da7ed; border-radius: 20px; color: #bfd0ff; font-size: 11px; }
      .counts { display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px; margin: 16px 0 13px; }
      .count strong { display: block; font-size: 27px; font-weight: 500; line-height: 1.15; }
      .count span { color: #c4b1c1; font-size: 12px; }
      .latest { min-height: 38px; border-top: 1px solid #5b3e56; padding-top: 10px; overflow-wrap: anywhere; }
      .latest a { color: #f4e7f2; }
      .latest small { display: block; color: #c4b1c1; margin-top: 4px; }
      .card-foot { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-top: 10px; color: #c4b1c1; font-size: 11px; }
      .caught { padding: 5px 9px; font-size: 11px; }
      .caught.done { color: #b6d6c3; }
      .empty { color: #d1c1d0; border: 1px solid #70556c; border-radius: 10px; padding: 24px; }
      .error { color: #ffd3d7; border-color: #aa5968; }
      .loading { color: #c4b1c1; padding: 20px 0; }
      @media (max-width: 1100px) { .repo-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); } .topbar { flex-wrap: wrap; } }
      @media (max-width: 720px) {
        body { padding: 0 16px 24px; }
        .topbar { margin: 0 -16px 22px; padding: 12px 18px; gap: 10px; }
        .brand { min-width: 0; flex: 1 1 100%; }
        .account { margin-left: 0; }
        .nav { order: 2; }
        .intro { align-items: flex-start; flex-direction: column; }
        .repo-grid { grid-template-columns: 1fr; }
      }
    </style>
  </head>
  <body>
    <div class="topbar">
      <div class="brand">
        <div class="logo">M</div>
        <div><h1 id="brand-title">GitHub portfolio</h1><p>Daily portfolio practice</p></div>
      </div>
      <div class="nav" role="tablist" aria-label="Portfolio views">
        <button class="selected" data-filter="all" role="tab" aria-selected="true">Projects</button>
        <button data-filter="needs" role="tab" aria-selected="false">Needs me</button>
        <button data-filter="reviews" role="tab" aria-selected="false">Reviews</button>
      </div>
      <span class="account" id="account">GitHub</span>
      <span class="account" id="local-ai-status">Local AI…</span>
      <span class="updated" id="updated">Loading…</span>
    </div>
    <main>
      <div class="intro">
        <div>
          <div class="eyebrow">Forward motion</div>
          <h2>What moved while you were away?</h2>
          <p>Changes across your GitHub projects. Read-only triage helps you choose the next move.</p>
        </div>
        <button class="primary" id="refresh" type="button">Refresh repos</button>
      </div>
      <p class="summary" id="summary">Loading repositories…</p>
      <div class="toolbar">
        <label class="search"><input id="search" type="search" placeholder="Find any collected project" aria-label="Search repositories" /></label>
        <div class="filters" aria-label="Repository filters">
          <button class="selected" data-filter="all">All projects</button>
          <button data-filter="new">New to me</button>
          <button data-filter="needs">Needs me</button>
          <button data-filter="bot">Bot-only</button>
          <button data-filter="archived">Archived</button>
        </div>
      </div>
      <div class="subtoolbar">
        <div class="periods" aria-label="Activity period">
          <button class="selected" data-period="current">Current</button>
          <button data-period="1">24h</button>
          <button data-period="3">3d</button>
          <button data-period="7">7d</button>
          <button data-period="caught">Since caught up</button>
        </div>
        <div class="viewmodes" aria-label="Card layout">
          <button class="selected" data-layout="wall">Wall</button>
          <button data-layout="compact">Compact</button>
          <label class="sorters">Sort
            <select id="sort">
              <option value="active">Most active</option>
              <option value="name">Name</option>
              <option value="needs">Needs you</option>
              <option value="issues">Open issues + PRs</option>
            </select>
          </label>
          <label class="sorters">Show
            <select id="limit">
              <option value="30">30</option>
              <option value="60">60</option>
              <option value="all">All</option>
            </select>
          </label>
        </div>
      </div>
      <p class="snapshot" id="snapshot"></p>
      <div id="repos" class="repo-grid"><p class="loading">Connecting to GitHub…</p></div>
    </main>
    <script>
      let dashboard;
      let filter = "all";
      let period = "current";
      let layout = "wall";
      const byId = (id) => document.getElementById(id);
      function escapeText(element, value) { element.textContent = value ?? ""; }
      function safeLink(url) {
        try {
          const parsed = new URL(url);
          return parsed.protocol === "https:" ? parsed.href : null;
        } catch { return null; }
      }
      function age(value) {
        if (!value) return "unknown";
        const hours = Math.max(0, Math.floor((Date.now() - Date.parse(value)) / 3600000));
        if (hours < 1) return "just now";
        if (hours < 24) return hours + "h ago";
        const days = Math.floor(hours / 24);
        return days < 30 ? days + "d ago" : Math.floor(days / 30) + "mo ago";
      }
      function summary(data) {
        const active = data.repositories.filter((repo) => !repo.archived && (repo.openIssues || repo.openPullRequests)).length;
        const settled = data.repositories.filter((repo) => !repo.archived && !repo.openIssues && !repo.openPullRequests).length;
        const waiting = data.repositories.filter((repo) => repo.needsYou > 0).length;
        const archived = data.repositories.filter((repo) => repo.archived).length;
        return active + " active projects with open issues or PRs · " + settled +
          " already settled (0 open) · " + waiting + " with known decisions waiting · " + archived + " archived (" +
          data.repositories.length + " collected).";
      }
      function makeCard(repo) {
        const card = document.createElement("article");
        card.className = "card";
        const head = document.createElement("div");
        head.className = "card-head";
        const titleBox = document.createElement("div");
        const title = document.createElement("h3");
        const repoUrl = safeLink(repo.url);
        if (repoUrl) {
          const link = document.createElement("a");
          link.href = repoUrl;
          link.target = "_blank";
          link.rel = "noopener noreferrer";
          link.textContent = repo.name;
          title.append(link);
        } else {
          title.textContent = repo.name;
        }
        const subtitle = document.createElement("div");
        subtitle.className = "card-sub";
        subtitle.textContent = (repo.archived ? "Archived" : "Current") + " · active " + age(repo.activityAt);
        titleBox.append(title, subtitle);
        const badge = document.createElement("span");
        badge.className = "badge";
        badge.textContent = repo.needsYou ? "Needs you" : repo.archived ? "Archived" : "On track";
        head.append(titleBox, badge);
        card.append(head);

        if (repo.description) {
          const description = document.createElement("p");
          description.className = "card-sub";
          description.textContent = repo.description;
          card.append(description);
        }

        const counts = document.createElement("div");
        counts.className = "counts";
        for (const [number, label] of [
          [repo.openIssues, "open issues"],
          [repo.openPullRequests, "open PRs"],
          [repo.needsYou, "waiting on you"],
        ]) {
          const count = document.createElement("div");
          count.className = "count";
          const value = document.createElement("strong");
          value.textContent = number.toLocaleString();
          const caption = document.createElement("span");
          caption.textContent = label;
          count.append(value, caption);
          counts.append(count);
        }
        card.append(counts);

        const latest = document.createElement("div");
        latest.className = "latest";
        if (repo.latest) {
          const itemUrl = safeLink(repo.latest.url);
          if (itemUrl) {
            const link = document.createElement("a");
            link.href = itemUrl;
            link.target = "_blank";
            link.rel = "noopener noreferrer";
            link.textContent = repo.latest.title;
            latest.append(link);
          } else {
            latest.textContent = repo.latest.title;
          }
          const meta = document.createElement("small");
          const decision = repo.latest.reviewDecision ? " · " + repo.latest.reviewDecision.replaceAll("_", " ") : "";
          meta.textContent = repo.latest.kind + " · " + age(repo.latest.updatedAt) + decision;
          latest.append(meta);
        } else {
          latest.textContent = "No open issue or PR activity";
        }
        card.append(latest);

        const foot = document.createElement("div");
        foot.className = "card-foot";
        const pushed = document.createElement("span");
        pushed.textContent = "Latest push " + age(repo.pushedAt);
        const caught = document.createElement("button");
        const isCaughtUp = Date.parse(repo.caughtUpAt) >= Date.parse(repo.activityAt);
        caught.className = "caught" + (isCaughtUp ? " done" : "");
        caught.textContent = isCaughtUp ? "Caught up" : "Catch up";
        caught.disabled = isCaughtUp;
        caught.addEventListener("click", () => markCaughtUp(repo.name));
        foot.append(pushed, caught);
        card.append(foot);
        return card;
      }
      function render() {
        if (!dashboard?.available) {
          byId("repos").className = "repo-grid";
          byId("repos").replaceChildren();
          const error = document.createElement("div");
          error.className = "empty error";
          error.textContent = "Could not load GitHub repositories: " + (dashboard?.detail || "Unknown error");
          byId("repos").append(error);
          escapeText(byId("summary"), "GitHub data is unavailable. Check that gh is installed and signed into the selected account.");
          return;
        }
        escapeText(byId("brand-title"), dashboard.login + " projects");
        escapeText(byId("account"), "@" + dashboard.login);
        escapeText(byId("updated"), "Updated " + age(dashboard.updatedAt));
        const local = dashboard.localModels;
        const localStatus = local.available
          ? "Ollama · " + local.models.length + " models"
          : "Ollama offline";
        escapeText(byId("local-ai-status"), localStatus);
        byId("local-ai-status").title = local.available
          ? (local.models.join(", ") || "Ollama is running; no models installed.")
          : local.detail;
        escapeText(byId("summary"), summary(dashboard));
        escapeText(byId("snapshot"), "Snapshot: " + new Date(dashboard.updatedAt).toLocaleString() +
          " · Human activity first; activity is based on pushes and open issue/PR updates. Reviews shows GitHub requests, not multi-model runs.");

        const query = byId("search").value.trim().toLowerCase();
        const now = Date.now();
        const visible = dashboard.repositories.filter((repo) => {
          if (filter === "needs" && !repo.needsYou) return false;
          if (filter === "reviews" && !repo.reviewRequests) return false;
          if (filter === "new" && Date.now() - Date.parse(repo.firstSeenAt) > 30 * 86400000) return false;
          if (filter === "bot" && !repo.botActivity) return false;
          if (filter === "archived" && !repo.archived) return false;
          if (filter !== "archived" && repo.archived) return false;
          if (query && !(repo.name + " " + repo.description).toLowerCase().includes(query)) return false;
          if (period === "caught" && Date.parse(repo.activityAt) <= Date.parse(repo.caughtUpAt)) return false;
          if (period !== "current" && period !== "caught") {
            const cutoff = now - Number(period) * 86400000;
            if (Date.parse(repo.activityAt) < cutoff) return false;
          }
          if (period === "current" && !repo.openIssues && !repo.openPullRequests &&
              Date.parse(repo.activityAt) < now - 7 * 86400000) return false;
          return true;
        });

        const sort = byId("sort").value;
        visible.sort((a, b) => {
          if (sort === "name") return a.name.localeCompare(b.name);
          if (sort === "needs") return b.needsYou - a.needsYou || a.name.localeCompare(b.name);
          if (sort === "issues") return (b.openIssues + b.openPullRequests) - (a.openIssues + a.openPullRequests);
          return Date.parse(b.activityAt) - Date.parse(a.activityAt);
        });
        const limit = byId("limit").value;
        const shown = limit === "all" ? visible : visible.slice(0, Number(limit));
        const repoContainer = byId("repos");
        repoContainer.className = "repo-grid" + (layout === "compact" ? " compact" : "");
        repoContainer.replaceChildren();
        if (!shown.length) {
          const empty = document.createElement("div");
          empty.className = "empty";
          empty.textContent = "No projects match these filters.";
          repoContainer.append(empty);
        } else {
          for (const repo of shown) repoContainer.append(makeCard(repo));
        }
        if (visible.length > shown.length) {
          const more = document.createElement("p");
          more.className = "snapshot";
          more.textContent = "Showing " + shown.length + " of " + visible.length + " matching repositories.";
          repoContainer.append(more);
        }
      }
      async function refresh() {
        byId("refresh").disabled = true;
        byId("refresh").textContent = "Refreshing…";
        try {
          const response = await fetch("/api/refresh", { method: "POST" });
          if (!response.ok) throw new Error("Refresh failed (HTTP " + response.status + ").");
          dashboard = await response.json();
          render();
        } catch (error) {
          escapeText(byId("summary"), error.message);
        } finally {
          byId("refresh").disabled = false;
          byId("refresh").textContent = "Refresh repos";
        }
      }
      async function markCaughtUp(name) {
        try {
          const response = await fetch("/api/caught-up", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ repository: name }),
          });
          if (!response.ok) throw new Error("Could not save caught-up state.");
          dashboard = await response.json();
          render();
        } catch (error) {
          escapeText(byId("summary"), error.message);
        }
      }
      document.querySelectorAll("[data-filter]").forEach((button) => button.addEventListener("click", () => {
        filter = button.dataset.filter;
        document.querySelectorAll("[data-filter]").forEach((item) => {
          const selected = item.dataset.filter === filter;
          item.classList.toggle("selected", selected);
          if (item.hasAttribute("role")) item.setAttribute("aria-selected", String(selected));
        });
        render();
      }));
      document.querySelectorAll("[data-period]").forEach((button) => button.addEventListener("click", () => {
        period = button.dataset.period;
        document.querySelectorAll("[data-period]").forEach((item) => item.classList.toggle("selected", item === button));
        render();
      }));
      document.querySelectorAll("[data-layout]").forEach((button) => button.addEventListener("click", () => {
        layout = button.dataset.layout;
        document.querySelectorAll("[data-layout]").forEach((item) => item.classList.toggle("selected", item === button));
        render();
      }));
      byId("search").addEventListener("input", render);
      byId("sort").addEventListener("change", render);
      byId("limit").addEventListener("change", render);
      byId("refresh").addEventListener("click", refresh);
      fetch("/api/status").then((response) => response.json()).then((data) => {
        dashboard = data;
        render();
      }).catch((error) => {
        dashboard = { available: false, detail: error.message };
        render();
      });
    </script>
  </body>
</html>`;
}

async function startServer(entry) {
    const server = createServer(async (request, response) => {
        try {
            const pathname = new URL(request.url, "http://127.0.0.1").pathname;
            if (request.method === "GET" && pathname === "/") {
                response.writeHead(200, {
                    "Content-Type": "text/html; charset=utf-8",
                    "Cache-Control": "no-store",
                });
                response.end(renderHtml());
                return;
            }
            if (request.method === "GET" && pathname === "/api/status") {
                sendJson(response, 200, entry.status);
                return;
            }
            if (request.method === "POST" && pathname === "/api/refresh") {
                sendJson(response, 200, await refreshDashboard(entry));
                return;
            }
            if (request.method === "POST" && pathname === "/api/caught-up") {
                const body = await readRequestBody(request);
                sendJson(response, 200, await markCaughtUp(entry, body.repository));
                return;
            }
            response.writeHead(404);
            response.end("Not found");
        } catch (error) {
            sendJson(response, 400, { error: error.message });
        }
    });
    await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", resolve);
    });
    return { server, url: `http://127.0.0.1:${server.address().port}/` };
}

const actionHandlers = {
    refresh: async ({ instanceId }) => {
        const entry = instances.get(instanceId);
        if (!entry) throw new Error(`Dashboard instance "${instanceId}" is not open.`);
        return refreshDashboard(entry);
    },
    mark_caught_up: async ({ instanceId, input }) => {
        const entry = instances.get(instanceId);
        if (!entry) throw new Error(`Dashboard instance "${instanceId}" is not open.`);
        return markCaughtUp(entry, input.repository);
    },
};

await joinSession({
    canvases: {
        definitions: [
            createCanvas({
                ...declaration,
                actions: declaration.actions?.map((action) => ({
                    ...action,
                    handler: actionHandlers[action.name],
                })),
                open: async (ctx) => {
                    let entry = instances.get(ctx.instanceId);
                    if (!entry) {
                        entry = { status: { available: false, detail: "Loading GitHub repositories…" } };
                        entry.serverInfo = await startServer(entry);
                        instances.set(ctx.instanceId, entry);
                    }
                    await refreshDashboard(entry);
                    return { title: declaration.displayName, url: entry.serverInfo.url };
                },
                onClose: async ({ instanceId }) => {
                    const entry = instances.get(instanceId);
                    if (!entry) return;
                    instances.delete(instanceId);
                    await new Promise((resolve, reject) => {
                        entry.serverInfo.server.close((error) => error ? reject(error) : resolve());
                    });
                },
            }),
        ],
    },
});
