import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { ENDURANCE_ROOT, SIMULATORS_DIR, createTempSandbox } from "../lib/sandbox.mjs";
import { SimulatedAgentClient } from "../lib/protocol-clients.mjs";
import { sleep } from "../simulators/sim-engine.mjs";

const BIN_DIR = join(ENDURANCE_ROOT, "bin");

test("les lanceurs bin/ (.cmd sous Windows, .sh sous Unix) répondent à --version", () => {
  const launchers = [
    ["codex-sim", /codex-sim/],
    ["claude-acp-sim", /acp-sim/],
    ["vibe-acp-sim", /acp-sim/],
    ["opencode-sim", /acp-sim/],
    ["zcode-sim", /zcode-sim/],
  ];
  for (const [name, pattern] of launchers) {
    let out;
    if (process.platform === "win32") {
      out = execFileSync("cmd.exe", ["/d", "/c", "call", join(BIN_DIR, `${name}.cmd`), "--version"], {
        encoding: "utf8",
        windowsHide: true,
      });
    } else {
      out = execFileSync("sh", [join(BIN_DIR, `${name}.sh`), "--version"], { encoding: "utf8" });
    }
    assert.match(out.trim(), pattern);
  }
});

test("Codex refuse un second écrivain concurrent sur le même fil (verrou inter-processus)", async () => {
  const sandbox = createTempSandbox({ includeSecondary: false });
  try {
    const c1 = new SimulatedAgentClient({ agent: "codex", cwd: sandbox.primaryRepo, env: sandbox.agentEnv() });
    await c1.start();
    const threadId = await c1.openSession();

    const c2 = new SimulatedAgentClient({ agent: "codex", cwd: sandbox.primaryRepo, env: sandbox.agentEnv() });
    await c2.start();
    await assert.rejects(
      () => c2.openSession(threadId),
      /already has an active writer/i
    );

    // Une fois c1 fermé proprement, c2 peut reprendre le fil.
    await c1.close();
    const resumedId = await c2.openSession(threadId);
    assert.equal(resumedId, threadId);
    await c2.close();
  } finally {
    sandbox.cleanup();
  }
});

test("Codex prend en charge turn/steer pendant un tour actif", async () => {
  const sandbox = createTempSandbox({ includeSecondary: false });
  try {
    const c = new SimulatedAgentClient({ agent: "codex", cwd: sandbox.primaryRepo, env: sandbox.agentEnv() });
    await c.start();
    await c.openSession();

    const turnPromise = c.sendPrompt('Travail long [SIM:{"id":"steer-1","chunks":6,"chunkDelayMs":40}]');
    await sleep(60);
    const steered = await c.proc.rpc("turn/steer", {
      threadId: c.sessionId,
      expectedTurnId: c.activeTurnId,
      input: [{ type: "text", text: "Précision en cours de route", text_elements: [] }],
    });
    assert.equal(steered.accepted, true);
    const result = await turnPromise;
    assert.equal(result.status, "completed");
    assert.match(result.text, /\[STEERED:1\]/);
    await c.close();
  } finally {
    sandbox.cleanup();
  }
});

test("les actions IA ponctuelles (relecteur / revue de diff) respectent le format attendu par editor_action.rs", () => {
  const sandbox = createTempSandbox({ includeSecondary: false });
  try {
    const env = sandbox.agentEnv();
    const prompt = 'Analyse diff [SIM:{"id":"rev-1"}]';

    // Claude --print --output-format json
    const claudeOut = execFileSync(
      process.execPath,
      [join(SIMULATORS_DIR, "acp-sim.mjs"), "--agent", "claude", "--print", "--output-format", "json"],
      { input: prompt, encoding: "utf8", env }
    );
    const claudeJson = JSON.parse(claudeOut.trim());
    assert.match(claudeJson.structured_output.text, /ENDURANCE_ACK id=rev-1/);

    // Vibe --prompt --output json
    const vibeOut = execFileSync(
      process.execPath,
      [join(SIMULATORS_DIR, "acp-sim.mjs"), "--agent", "vibe", "--prompt", "--output", "json"],
      { input: prompt, encoding: "utf8", env }
    );
    const vibeEntries = JSON.parse(vibeOut.trim());
    const vibeInner = JSON.parse(vibeEntries.at(-1).content[0].text);
    assert.match(vibeInner.text, /ENDURANCE_ACK id=rev-1/);

    // OpenCode --standalone run --format json
    const ocOut = execFileSync(
      process.execPath,
      [join(SIMULATORS_DIR, "acp-sim.mjs"), "--agent", "opencode", "--standalone", "run", "--format", "json"],
      { input: prompt, encoding: "utf8", env }
    );
    const ocEvent = JSON.parse(ocOut.trim());
    assert.equal(ocEvent.type, "text");
    assert.match(JSON.parse(ocEvent.part.text).text, /ENDURANCE_ACK id=rev-1/);
  } finally {
    sandbox.cleanup();
  }
});

test("Codex action éditeur avec outputSchema renvoie un JSON {\"text\": ...} décodable", async () => {
  const sandbox = createTempSandbox({ includeSecondary: false });
  try {
    const c = new SimulatedAgentClient({ agent: "codex", cwd: sandbox.primaryRepo, env: sandbox.agentEnv() });
    await c.start();
    const started = await c.proc.rpc("thread/start", {
      cwd: sandbox.primaryRepo,
      ephemeral: true,
      sandbox: "read-only",
      approvalPolicy: "never",
    });
    c.sessionId = started.thread.id;
    const chunks = [];
    const done = new Promise((resolve) => {
      c.currentTurn = {
        chunks,
        onChunk: (d) => chunks.push(d),
        finish: (status) => resolve(status),
        fail: () => resolve("failed"),
      };
    });
    await c.proc.rpc("turn/start", {
      threadId: c.sessionId,
      cwd: sandbox.primaryRepo,
      approvalPolicy: "never",
      outputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
      input: [{ type: "text", text: 'Revue [SIM:{"id":"ed-1"}]', text_elements: [] }],
    });
    assert.equal(await done, "completed");
    const parsed = JSON.parse(chunks.join(""));
    assert.equal(typeof parsed.text, "string");
    assert.match(parsed.text, /ed-1/);
    await c.close();
  } finally {
    sandbox.cleanup();
  }
});

test("les mises à jour de sous-agents ACP (Claude, Vibe, OpenCode) suivent les schémas de acp.rs", async () => {
  const sandbox = createTempSandbox({ includeSecondary: false });
  try {
    for (const agent of ["claude", "vibe", "opencode"]) {
      const c = new SimulatedAgentClient({ agent, cwd: sandbox.primaryRepo, env: sandbox.agentEnv() });
      await c.start();
      await c.openSession();
      const res = await c.sendPrompt(
        'Sous-agent [SIM:{"id":"sub-1","chunks":2,"subagent":{"id":"child-42","title":"explore","text":"fait"}}]'
      );
      assert.equal(res.status, "completed");
      if (agent === "claude") {
        assert.ok(c.events.some((e) => e.params?.update?.sessionUpdate === "subagent_update"));
      } else if (agent === "vibe") {
        assert.ok(c.events.some((e) => e.params?.update?._meta?.effect_kind === "subagent"));
      } else {
        assert.ok(c.events.some((e) => e.params?.update?._meta?.["opencode/child-session"]?.id === "child-42"));
      }
      await c.close();
    }
  } finally {
    sandbox.cleanup();
  }
});

test("un simulateur bloque toute écriture dans .git/ du dépôt temporaire", async () => {
  const sandbox = createTempSandbox({ includeSecondary: false });
  try {
    const c = new SimulatedAgentClient({ agent: "codex", cwd: sandbox.primaryRepo, env: sandbox.agentEnv() });
    await c.start();
    await c.openSession();
    const res = await c.sendPrompt(
      'Tentative git [SIM:{"id":"git-deny","writeFile":{"path":".git/config","content":"bad"}}]'
    );
    assert.equal(res.status, "failed");
    assert.match(res.error || "", /refusée/i);
    await c.close();
  } finally {
    sandbox.cleanup();
  }
});

test("un simulateur lancé via le shim externe généré par sandbox.mjs exécute un échange réel", async () => {
  const sandbox = createTempSandbox({ includeSecondary: false });
  try {
    const launcher = sandbox.launchers["zcode-sim"];
    const child =
      process.platform === "win32"
        ? spawn("cmd.exe", ["/d", "/c", "call", launcher, "app-server", "--stdio"], {
            cwd: sandbox.primaryRepo,
            env: sandbox.agentEnv(),
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          })
        : spawn(launcher, ["app-server", "--stdio"], {
            cwd: sandbox.primaryRepo,
            env: sandbox.agentEnv(),
            stdio: ["pipe", "pipe", "pipe"],
          });

    const line = await new Promise((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("timeout shim")), 10_000);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d) => {
        buf += d;
        const nl = buf.indexOf("\n");
        if (nl >= 0) {
          clearTimeout(timer);
          resolve(buf.slice(0, nl));
        }
      });
      child.stdin.write(`${JSON.stringify({ id: 1, method: "runtime/capabilities", params: {} })}\n`);
    });
    const parsed = JSON.parse(line);
    assert.equal(parsed.result.sessionWorkspaceRouting, true);
    child.stdin.end();
    await new Promise((resolve) => child.on("exit", resolve));
  } finally {
    sandbox.cleanup();
  }
});
