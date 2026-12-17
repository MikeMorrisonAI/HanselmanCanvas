import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { Script } from "node:vm";
import { createCapabilities } from "./capabilities.mjs";

function fixture(confirmUser = async () => true) {
    const calls = [];
    let login = "alice";
    let head = "head1";
    let updated = "yesterday";
    const run = async (args) => {
        calls.push(args);
        const path = args[1];
        if (path === "user") return login;
        if (args.includes("-X")) return JSON.stringify({ id: 1, number: 7, html_url: "https://github.com/o/r/issues/7", state: "open" });
        if (path === "repos/o/r") return "{}";
        if (path === "repos/o/r/issues?state=open&per_page=100") return JSON.stringify([[{ number: 7, title: "Old", html_url: "https://github.com/o/r/issues/7" }, { number: 3, pull_request: {} }]]);
        if (path === "repos/o/r/pulls?state=open&per_page=100") return JSON.stringify([[{ number: 3, title: "PR", html_url: "https://github.com/o/r/pull/3" }]]);
        if (path === "repos/o/r/issues/7") return JSON.stringify({ number: 7, title: "Old", body: "Original", state: "open", updated_at: updated });
        if (path === "repos/o/r/pulls/3") return JSON.stringify({ number: 3, title: "PR", body: "Description", state: "open", updated_at: updated, head: { sha: head }, base: { sha: "base1" } });
        throw new Error(`Unexpected ${path}`);
    };
    return {
        service: createCapabilities({ run, confirmUser }), calls,
        setLogin: (value) => { login = value; },
        setHead: (value) => { head = value; },
        setUpdated: (value) => { updated = value; },
    };
}

test("GitHub writes start disabled and review submissions are gated", async () => {
    const { service, calls } = fixture();
    assert.deepEqual(service.settings(), { writes: false });
    await assert.rejects(service.prepareWrite({}), /disabled/);
    await assert.rejects(service.prepareGithubReview({}), /disabled/);
    assert.equal(calls.length, 0);
    assert.throws(() => service.setEnabled("writes", "true"), /Invalid/);
});

test("host rejection or disabling while confirmation is open prevents changes", async () => {
    let resolveConfirmation;
    const { service, calls } = fixture(() => new Promise((resolve) => { resolveConfirmation = resolve; }));
    service.setEnabled("writes", true);
    const input = { repository: "o/r", kind: "issue", operation: "create", title: "New", body: "" };
    const prepared = await service.prepareWrite(input);
    const confirming = service.confirm(prepared.id);
    service.setEnabled("writes", false);
    resolveConfirmation(true);
    await assert.rejects(confirming, /disabled/);
    assert.equal(calls.filter((args) => args.includes("-X")).length, 0);

    const denied = fixture(async () => false);
    denied.service.setEnabled("writes", true);
    const second = await denied.service.prepareWrite(input);
    await assert.rejects(denied.service.confirm(second.id), /declined/);
    assert.equal(denied.calls.filter((args) => args.includes("-X")).length, 0);
});

test("GitHub change requires a single-use confirmation and disabling revokes it", async () => {
    const { service, calls } = fixture();
    service.setEnabled("writes", true);
    const input = { repository: "o/r", kind: "issue", operation: "create", title: "New", body: "text" };
    const first = await service.prepareWrite(input);
    assert.equal(calls.filter((args) => args.includes("-X")).length, 0);
    service.setEnabled("writes", false);
    await assert.rejects(service.confirm(first.id), /expired|disabled/);
    service.setEnabled("writes", true);
    const second = await service.prepareWrite(input);
    assert.equal((await service.confirm(second.id)).number, 7);
    await assert.rejects(service.confirm(second.id), /already used/);
    assert.equal(calls.filter((args) => args.includes("-X")).length, 1);
});

test("validation and account or item changes prevent mutations", async () => {
    const { service, calls, setLogin, setUpdated } = fixture();
    service.setEnabled("writes", true);
    await assert.rejects(service.prepareWrite({ repository: "../r", kind: "issue", operation: "create" }), /owner\/name/);
    const input = { repository: "o/r", kind: "issue", operation: "edit", number: "7", updatedAt: "yesterday", title: "New", body: "" };
    const first = await service.prepareWrite(input);
    setLogin("bob");
    await assert.rejects(service.confirm(first.id), /account changed/);
    setLogin("alice");
    const second = await service.prepareWrite(input);
    setUpdated("today");
    await assert.rejects(service.confirm(second.id), /item changed/);
    assert.equal(calls.filter((args) => args.includes("-X")).length, 0);
});

test("PR creation and issue closure send the confirmed fields", async () => {
    const { service, calls } = fixture();
    service.setEnabled("writes", true);
    const pull = await service.prepareWrite({
        repository: "o/r", kind: "pull", operation: "create", title: "PR", body: "details", head: "feature", base: "main",
    });
    await service.confirm(pull.id);
    assert.deepEqual(calls.find((args) => args.includes("-X")), [
        "api", "repos/o/r/pulls", "-X", "POST", "-f", "title=PR", "-f", "body=details", "-f", "head=feature", "-f", "base=main",
    ]);
    const issue = await service.prepareWrite({ repository: "o/r", kind: "issue", operation: "close", number: "7", updatedAt: "yesterday" });
    await service.confirm(issue.id);
    assert.deepEqual(calls.filter((args) => args.includes("-X"))[1], [
        "api", "repos/o/r/issues/7", "-X", "PATCH", "-f", "state=closed",
    ]);
});

test("tile lists exclude pull requests from issues and details preserve editable text", async () => {
    const { service, calls } = fixture();
    assert.deepEqual((await service.listItems({ repository: "o/r", kind: "issue" })).map((item) => item.number), [7]);
    assert.deepEqual((await service.listItems({ repository: "o/r", kind: "pull" })).map((item) => item.number), [3]);
    const item = await service.getItem({ repository: "o/r", kind: "issue", number: 7 });
    assert.equal(item.body, "Original");
    assert.equal(item.updatedAt, "yesterday");
    assert.equal(calls.some((args) => args.includes("-X")), false);
});

test("review submits confirmed action for the viewed head and rejects changed heads", async () => {
    const { service, calls, setHead } = fixture();
    service.setEnabled("writes", true);
    const input = { repository: "o/r", number: 3, event: "REQUEST_CHANGES", body: "Please fix", head: "head1" };
    const prepared = await service.prepareGithubReview(input);
    setHead("head2");
    await assert.rejects(service.confirm(prepared.id), /changed/);
    await assert.rejects(service.prepareGithubReview(input), /changed/);
    setHead("head1");
    const next = await service.prepareGithubReview(input);
    await service.confirm(next.id);
    assert.deepEqual(calls.find((args) => args[1] === "repos/o/r/pulls/3/reviews"), [
        "api", "repos/o/r/pulls/3/reviews", "-X", "POST", "-f", "event=REQUEST_CHANGES", "-f", "body=Please fix", "-f", "commit_id=head1",
    ]);
});

test("assigned issues and review requests appear separately and open the correct item", async () => {
    const source = await readFile(new URL("./extension.mjs", import.meta.url), "utf8");
    const body = source.slice(source.indexOf("      function displayYourWork("), source.indexOf("      async function displayItems("));
    const content = { children: [], append(item) { this.children.push(item); } };
    const message = { textContent: "" };
    const calls = [];
    const document = { createElement: () => ({ children: [], append(item) { this.children.push(item); } }) };
    const display = new Function("document", "openWork", "byId", "workButton", "displayItem",
        `${body}\nreturn displayYourWork;`)(document, () => {}, (id) => id === "work-content" ? content : message,
        (label, action) => ({ label, action }), (...args) => calls.push(args));
    display({
        name: "o/r", assignedIssueCount: 2,
        assignedItems: [{ number: 7, title: "Issue" }],
        requestedReviews: [{ number: 3, title: "PR" }],
    });
    assert.deepEqual(content.children.map((item) => item.textContent || item.children[0]?.label),
        ["Assigned issues", "#7 Issue", "Review requests", "#3 PR"]);
    content.children[1].children[0].action();
    content.children[3].children[0].action();
    assert.deepEqual(calls, [["o/r", "issue", 7, false], ["o/r", "pull", 3, true]]);
    assert.match(message.textContent, /missing/);
});

test("tile actions are placed beneath their corresponding counts", async () => {
    const source = await readFile(new URL("./extension.mjs", import.meta.url), "utf8");
    const renderSource = source.slice(source.indexOf("function renderHtml("), source.indexOf("async function startServer("));
    const html = new Function(`${renderSource}\nreturn renderHtml;`)()("test");
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    const body = script.slice(script.indexOf("      function makeCard("), script.indexOf("      function render()"));
    const document = { createElement: () => ({ children: [], append(...items) { this.children.push(...items); }, addEventListener() {} }) };
    const makeCard = new Function("document", "safeLink", "age", "workButton", "filter",
        `${body}\nreturn makeCard;`)(document, () => null, () => "", (label) => ({ label }), "all");
    const card = makeCard({
        name: "o/r", url: "", archived: false, needsYou: 2, openIssues: 7, openPullRequests: 1,
        caughtUpAt: "2026-01-01", activityAt: "2026-01-01",
    });
    const counts = card.children.find((child) => child.className === "counts");
    assert.deepEqual(counts.children.map((count) => count.children[2].label),
        ["Issues", "Pull requests", "Assigned issues & reviews"]);
});

test("lost canvas connection reports recovery and warns against retrying uncertain writes", async () => {
    const source = await readFile(new URL("./extension.mjs", import.meta.url), "utf8");
    const body = source.slice(source.indexOf("      async function fetchCanvas("), source.indexOf("      const themeButton"));
    let calls = 0;
    const fetchCanvas = new Function("fetch", `${body}\nreturn fetchCanvas;`)(async () => {
        calls++;
        throw new TypeError("Failed to fetch");
    });
    await assert.rejects(fetchCanvas("/api/capabilities/items"), /Reopen HanselmanCanvas/);
    await assert.rejects(fetchCanvas("/api/theme"), /Reopen HanselmanCanvas/);
    await assert.rejects(fetchCanvas("/api/capabilities/confirm"), /may have completed; check GitHub before retrying/);
    assert.equal(calls, 3);
});

test("canvas HTTP endpoints enforce origin, token, and disabled gates", async () => {
    const source = await readFile(new URL("./extension.mjs", import.meta.url), "utf8");
    const helpers = source.slice(source.indexOf("function sendJson("), source.indexOf("const actionHandlers ="));
    const startServer = new Function(
        "createServer", "readTheme", "writeTheme", "refreshDashboard", "markCaughtUp",
        `${helpers}\nreturn startServer;`,
    )(createServer, async () => "dark", async () => {}, async () => ({}), async () => ({}));
    const entry = { status: {}, capabilities: fixture().service };
    entry.serverInfo = await startServer(entry);
    try {
        const origin = entry.serverInfo.url.slice(0, -1);
        const page = await (await fetch(entry.serverInfo.url)).text();
        const script = page.match(/<script>([\s\S]*?)<\/script>/)[1];
        assert.doesNotThrow(() => new Script(script));
        const request = (path, body, headers = {}) => fetch(`${origin}${path}`, {
            method: "POST",
            headers: { origin, "content-type": "application/json", "x-canvas-token": entry.capabilities.token, ...headers },
            body: JSON.stringify(body),
        });
        assert.equal((await request("/api/capabilities/settings", { name: "writes", enabled: true }, { origin: "https://evil.example" })).status, 403);
        assert.equal((await request("/api/capabilities/settings", { name: "writes", enabled: true }, { "x-canvas-token": "wrong" })).status, 403);
        assert.equal((await request("/api/capabilities/write", {})).status, 400);
        assert.equal((await request("/api/capabilities/settings", { name: "writes", enabled: true })).status, 200);
        assert.deepEqual(await (await request("/api/capabilities/state", {})).json(), { writes: true });
        assert.equal((await request("/api/capabilities/review", {})).status, 404);
    } finally {
        await new Promise((resolve, reject) => entry.serverInfo.server.close((error) => error ? reject(error) : resolve()));
    }
});
