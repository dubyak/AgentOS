import { appendFileSync, existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";

const mode = process.argv[2];

async function readStdin() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

function completedEnvelope(output) {
  return JSON.stringify({ status: "completed", output, artifacts: [] });
}

if (mode === "success") {
  const input = await readStdin();
  process.stdout.write(`fixture complete: ${input}`);
} else if (mode === "failure") {
  process.stderr.write("fixture failed\n");
  process.exitCode = 7;
} else if (mode === "malformed") {
  process.stdout.write('{"type":"progress","message":"first"}\nnot-json\n{"type":"result","result":"done"}\n');
} else if (mode === "large") {
  process.stdout.write("x".repeat(32_000));
} else if (mode === "empty-lines") {
  process.stdout.write("\n".repeat(100_000));
} else if (mode === "emit-secrets") {
  process.stdout.write(`Authorization: Bearer stdout-secret ${process.env.OPENAI_API_KEY}\n`);
  process.stdout.write('{"authorization":"json-secret"}\n');
  process.stdout.write(`home=${process.env.HOME}\n`);
  process.stderr.write(`Authorization: Bearer stderr-secret ${process.env.OPENAI_API_KEY}\n`);
} else if (mode === "inspect") {
  const input = await readStdin();
  process.stdout.write(JSON.stringify({ args: process.argv.slice(3), input, leaked: process.env.AGENTOS_TEST_SECRET }));
} else if (mode === "write-environment") {
  writeFileSync(process.argv[3], JSON.stringify({
    HOME: process.env.HOME,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    CURSOR_CONFIG_DIR: process.env.CURSOR_CONFIG_DIR,
    CURSOR_DATA_DIR: process.env.CURSOR_DATA_DIR,
    AGENTOS_TEST_SECRET: process.env.AGENTOS_TEST_SECRET,
  }));
} else if (mode === "wait") {
  process.on("SIGTERM", () => {});
  if (process.argv[3]) appendFileSync(process.argv[3], "ready");
  setInterval(() => {}, 1_000);
} else if (mode === "spawn-child") {
  const pidFile = process.argv[3];
  const readyFile = `${pidFile}.ready`;
  const child = spawn(process.execPath, [new URL(import.meta.url).pathname, "wait", readyFile], {
    stdio: "ignore",
  });
  while (true) {
    try {
      if (readFileSync(readyFile, "utf8")) break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  appendFileSync(pidFile, String(child.pid));
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1_000);
} else if (mode === "spawn-child-parent-exits") {
  const pidFile = process.argv[3];
  const readyFile = `${pidFile}.ready`;
  const child = spawn(process.execPath, [new URL(import.meta.url).pathname, "wait", readyFile], {
    stdio: "ignore",
  });
  while (true) {
    try {
      if (readFileSync(readyFile, "utf8")) break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  appendFileSync(pidFile, String(child.pid));
  process.on("SIGTERM", () => process.exit(0));
  setInterval(() => {}, 1_000);
} else if (mode === "spawn-child-and-exit") {
  const pidFile = process.argv[3];
  const readyFile = `${pidFile}.ready`;
  const child = spawn(process.execPath, [new URL(import.meta.url).pathname, "wait", readyFile], {
    detached: false,
    stdio: "ignore",
  });
  child.unref();
  while (true) {
    try {
      if (readFileSync(readyFile, "utf8")) break;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  appendFileSync(pidFile, String(child.pid));
} else if (mode === "probe-codex") {
  if (process.argv.includes("--help")) {
    process.stdout.write("--json --ephemeral -C --sandbox --ask-for-approval --config --skip-git-repo-check --ignore-user-config --ignore-rules --strict-config\n");
  } else {
    await readStdin();
    process.stdout.write(JSON.stringify({
      type: "item.completed",
      item: { type: "agent_message", text: completedEnvelope("codex complete") },
    }) + "\n");
  }
} else if ([
  "probe-codex-needs-input",
  "probe-codex-malformed-success",
  "probe-codex-no-final",
  "probe-codex-malformed-final-marker",
  "probe-codex-spoof-metadata",
  "probe-codex-secret-output",
  "probe-codex-planning",
].includes(mode)) {
  if (process.argv.includes("--help")) {
    process.stdout.write("--json --ephemeral -C --sandbox --ask-for-approval --config --skip-git-repo-check --ignore-user-config --ignore-rules --strict-config\n");
  } else {
    await readStdin();
    if (
      process.argv[3]?.endsWith(".json")
      && process.argv.includes("login")
      && process.argv.includes("status")
    ) {
      writeFileSync(`${process.argv[3]}.availability.json`, JSON.stringify({
        OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      }));
    }
    if (process.argv[3]?.endsWith(".json") && process.argv.includes("exec") && process.argv.includes("--json")) {
      writeFileSync(process.argv[3], JSON.stringify({
        args: process.argv.slice(4),
        env: {
          HOME: process.env.HOME,
          CODEX_HOME: process.env.CODEX_HOME,
          OPENAI_API_KEY: process.env.OPENAI_API_KEY,
        },
      }));
    }
    if (mode === "probe-codex-no-final") {
      process.stdout.write(completedEnvelope("must not parse") + "\n");
      process.exit();
    }
    if (mode === "probe-codex-malformed-final-marker") {
      process.stdout.write(JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: completedEnvelope("stale result") },
      }) + "\n");
      process.stdout.write(JSON.stringify({
        type: "item.completed",
        item: { type: "agent_message", text: { status: "completed" } },
      }) + "\n");
      process.exit();
    }
    if (mode === "probe-codex-spoof-metadata") {
      process.stdout.write("malformed Authorization: Bearer process-diagnostic-secret\n");
      const text = JSON.stringify({
        status: "completed",
        output: "authoritative metadata",
        artifacts: [],
        exitCode: 99,
        diagnostics: ["model diagnostic"],
      });
      process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }) + "\n");
      process.exit();
    }
    if (mode === "probe-codex-secret-output") {
      const text = completedEnvelope("ghp_codex-provider-secret");
      process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }) + "\n");
      process.exit();
    }
    const text = mode === "probe-codex-needs-input"
      ? JSON.stringify({
          status: "needs_input",
          questions: [{ id: "project", prompt: "Which harness do you mean?" }],
          reason: "The target project changes the research scope.",
          suggested_assumptions: ["Assume AgentOS"],
        })
      : mode === "probe-codex-planning"
        ? completedEnvelope('{"decision":"plan","plan":"# Migration\\n\\n1. Test"}')
        : "not an agent result envelope";
    process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text } }) + "\n");
  }
} else if ([
  "probe-codex-subscription",
  "probe-codex-subscription-missing",
  "probe-codex-subscription-quota",
  "probe-codex-subscription-auth-expired",
  "probe-codex-subscription-profile-unsupported",
].includes(mode)) {
  if (process.argv.includes("login") && process.argv.includes("status")) {
    if (mode !== "probe-codex-subscription-missing") {
      process.stdout.write("Logged in using ChatGPT\n");
    } else {
      process.stderr.write("Not logged in\n");
      process.exitCode = 1;
    }
  } else if (process.argv.includes("--help")) {
    process.stdout.write("--json --ephemeral -C --sandbox --ask-for-approval --config --skip-git-repo-check --ignore-user-config --ignore-rules --strict-config\n");
  } else if (process.argv.includes("sandbox") && process.argv.includes("--permission-profile")) {
    if (mode === "probe-codex-subscription-profile-unsupported") {
      process.stderr.write("unknown permission profile configuration\n");
      process.exitCode = 2;
    }
  } else if (mode === "probe-codex-subscription-quota") {
    process.stderr.write("Usage limit reached for this subscription\n");
    process.exitCode = 1;
  } else if (mode === "probe-codex-subscription-auth-expired") {
    process.stderr.write("401 authentication_error: OAuth token expired\n");
    process.exitCode = 1;
  } else {
    if (process.argv.some((argument) => argument.startsWith("permissions.agentos-readonly.filesystem."))) {
      process.stderr.write("Error loading config.toml: invalid inline permission table\n");
      process.exitCode = 1;
      process.exit();
    }
    await readStdin();
    const text = JSON.stringify({ args: process.argv.slice(3), cwd: process.cwd(), env: {
      HOME: process.env.HOME,
      CODEX_HOME: process.env.CODEX_HOME,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    }, authPresent: existsSync(`${process.env.CODEX_HOME}/auth.json`),
    codexHomeInsideIsolatedHome: process.env.CODEX_HOME === `${process.env.HOME}/.codex` });
    process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: completedEnvelope(text) } }) + "\n");
  }
} else if (mode === "probe-codex-api-throttle") {
  if (process.argv.includes("--help")) {
    process.stdout.write("--json --ephemeral -C --sandbox --ask-for-approval --config --skip-git-repo-check --ignore-user-config --ignore-rules --strict-config\n");
  } else {
    process.stderr.write("429 rate limit exceeded; retry after 2 seconds\n");
    process.exitCode = 1;
  }
} else if (mode === "probe-codex-no-approval") {
  if (process.argv.includes("--help")) {
    process.stdout.write("--json --ephemeral -C --sandbox --color --skip-git-repo-check --ignore-user-config --ignore-rules --strict-config\n");
  } else {
    await readStdin();
    process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: completedEnvelope("unsafe") } }) + "\n");
  }
} else if (mode === "probe-codex-long-config") {
  if (process.argv.includes("--help")) {
    process.stdout.write("--json --ephemeral -C --sandbox --config --skip-git-repo-check --ignore-user-config --ignore-rules --strict-config\n");
  } else if (process.argv.includes("--config")) {
    await readStdin();
    process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: completedEnvelope("long config used") } }) + "\n");
  } else {
    process.stderr.write("wrong config flag\n");
    process.exitCode = 9;
  }
} else if (mode === "probe-codex-failure-secret") {
  if (process.argv.includes("--help")) {
    process.stdout.write("--json --ephemeral -C --sandbox --ask-for-approval --config --skip-git-repo-check --ignore-user-config --ignore-rules --strict-config\n");
  } else {
    process.stdout.write("malformed Authorization: Bearer diagnostic-secret\n");
    process.stderr.write("Authorization: Bearer failure-secret\n");
    process.exitCode = 7;
  }
} else if (mode === "probe-claude") {
  if (process.argv.includes("auth") && process.argv.includes("status")) {
    if (process.argv[3]?.endsWith(".json")) {
      writeFileSync(`${process.argv[3]}.availability.json`, JSON.stringify({
        ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      }));
    }
    process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }) + "\n");
  } else if (process.argv.includes("--help")) {
    process.stdout.write("--print --output-format --input-format --verbose --no-session-persistence --safe-mode --strict-mcp-config --mcp-config --tools --disable-slash-commands --setting-sources --permission-mode\n");
  } else {
    await readStdin();
    if (process.argv[3]?.endsWith(".json")) {
      writeFileSync(process.argv[3], JSON.stringify({
        args: process.argv.slice(4),
        env: {
          HOME: process.env.HOME,
          CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
          ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
        },
      }));
    }
    process.stdout.write(JSON.stringify({ type: "result", result: completedEnvelope("claude complete") }) + "\n");
  }
} else if ([
  "probe-claude-needs-input",
  "probe-claude-malformed-success",
  "probe-claude-no-final",
  "probe-claude-malformed-final-marker",
  "probe-claude-spoof-metadata",
  "probe-claude-secret-output",
  "probe-claude-planning",
].includes(mode)) {
  if (process.argv.includes("auth") && process.argv.includes("status")) {
    process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "claude.ai" }) + "\n");
  } else if (process.argv.includes("--help")) {
    process.stdout.write("--print --output-format --input-format --verbose --no-session-persistence --safe-mode --strict-mcp-config --mcp-config --tools --disable-slash-commands --setting-sources --permission-mode\n");
  } else {
    await readStdin();
    if (mode === "probe-claude-no-final") {
      process.stdout.write(completedEnvelope("must not parse") + "\n");
      process.exit();
    }
    if (mode === "probe-claude-malformed-final-marker") {
      process.stdout.write(JSON.stringify({ type: "result", result: completedEnvelope("stale result") }) + "\n");
      process.stdout.write(JSON.stringify({ type: "result", result: { status: "completed" } }) + "\n");
      process.exit();
    }
    if (mode === "probe-claude-spoof-metadata") {
      process.stdout.write("malformed Authorization: Bearer process-diagnostic-secret\n");
      const result = JSON.stringify({
        status: "completed",
        output: "authoritative metadata",
        artifacts: [],
        exitCode: 99,
        diagnostics: ["model diagnostic"],
      });
      process.stdout.write(JSON.stringify({ type: "result", result }) + "\n");
      process.exit();
    }
    if (mode === "probe-claude-secret-output") {
      const result = completedEnvelope("ghp_claude-provider-secret");
      process.stdout.write(JSON.stringify({ type: "result", result }) + "\n");
      process.exit();
    }
    const result = mode === "probe-claude-needs-input"
      ? JSON.stringify({
          status: "needs_input",
          questions: [{ id: "project", prompt: "Which harness do you mean?" }],
          reason: "The target project changes the research scope.",
          suggested_assumptions: ["Assume AgentOS"],
        })
      : mode === "probe-claude-planning"
        ? completedEnvelope('{"decision":"direct"}')
        : "not an agent result envelope";
    process.stdout.write(JSON.stringify({ type: "result", result }) + "\n");
  }
} else if ([
  "probe-claude-subscription",
  "probe-claude-subscription-missing",
  "probe-claude-subscription-quota",
  "probe-claude-subscription-auth-expired",
].includes(mode)) {
  if (process.argv.includes("auth") && process.argv.includes("status")) {
    const loggedIn = mode !== "probe-claude-subscription-missing";
    process.stdout.write(JSON.stringify({
      loggedIn,
      authMethod: loggedIn ? "claude.ai" : "none",
      apiProvider: "firstParty",
    }) + "\n");
    if (!loggedIn) process.exitCode = 1;
  } else if (process.argv.includes("--help")) {
    process.stdout.write("--print --output-format --input-format --verbose --no-session-persistence --safe-mode --strict-mcp-config --mcp-config --tools --disable-slash-commands --setting-sources --permission-mode\n");
  } else if (mode === "probe-claude-subscription-quota") {
    process.stderr.write("Monthly usage limit exhausted for this subscription\n");
    process.exitCode = 1;
  } else if (mode === "probe-claude-subscription-auth-expired") {
    process.stderr.write("401 authentication_error: OAuth session revoked\n");
    process.exitCode = 1;
  } else {
    await readStdin();
    const text = JSON.stringify({ args: process.argv.slice(3), cwd: process.cwd(), env: {
      HOME: process.env.HOME,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    }});
    process.stdout.write(JSON.stringify({ type: "result", result: completedEnvelope(text) }) + "\n");
  }
} else if (mode === "probe-claude-api-throttle") {
  if (process.argv.includes("--help")) {
    process.stdout.write("--print --output-format --input-format --verbose --no-session-persistence --safe-mode --strict-mcp-config --mcp-config --tools --disable-slash-commands --setting-sources --permission-mode\n");
  } else {
    process.stderr.write("Server is temporarily limiting requests (not your usage limit)\n");
    process.exitCode = 1;
  }
} else if (mode === "probe-codex-isolated") {
  if (process.argv.includes("--help")) {
    process.stdout.write("--json --ephemeral -C --sandbox --config --skip-git-repo-check --ignore-user-config --ignore-rules --strict-config\n");
  } else {
    await readStdin();
    const text = JSON.stringify({ args: process.argv.slice(3), cwd: process.cwd(), env: {
      HOME: process.env.HOME,
      CODEX_HOME: process.env.CODEX_HOME,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    }, authPresent: existsSync(`${process.env.CODEX_HOME}/auth.json`),
    configPresent: existsSync(`${process.env.CODEX_HOME}/config.toml`),
    codexHomeInsideIsolatedHome: process.env.CODEX_HOME === `${process.env.HOME}/.codex` });
    process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: completedEnvelope(text) } }) + "\n");
  }
} else if (mode === "probe-claude-isolated") {
  if (process.argv.includes("--help")) {
    process.stdout.write("--print --output-format --input-format --verbose --no-session-persistence --safe-mode --strict-mcp-config --mcp-config --tools --disable-slash-commands --setting-sources --permission-mode\n");
  } else {
    await readStdin();
    const text = JSON.stringify({ args: process.argv.slice(3), cwd: process.cwd(), env: {
      HOME: process.env.HOME,
      CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
      SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
      XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    }});
    process.stdout.write(JSON.stringify({ type: "result", result: completedEnvelope(text) }) + "\n");
  }
} else if ([
  "cursor-success",
  "cursor-needs-input",
  "cursor-malformed-stream",
  "cursor-no-final",
  "cursor-invalid-envelope",
  "cursor-provider-failure",
  "cursor-subscription-quota",
  "cursor-subscription-auth-expired",
  "cursor-timeout",
  "cursor-secret-stderr",
  "cursor-status-missing",
  "cursor-missing-flags",
  "cursor-sandbox-unavailable",
  "cursor-enable-unavailable",
  "cursor-enable-mcp",
  "cursor-provider-policy-mutation",
  "cursor-boundary-unavailable",
  "cursor-outer-boundary",
  "cursor-outer-write-boundary",
  "cursor-tool-boundary",
  "cursor-native-read-boundary",
  "cursor-native-alias-read",
  "cursor-doctor-ready",
  "cursor-doctor-mutation",
  "cursor-doctor-login-required",
  "cursor-doctor-unsupported",
  "cursor-doctor-unavailable",
].includes(mode)) {
  const boundaryTarget = mode === "cursor-outer-boundary" || mode === "cursor-outer-write-boundary"
    ? process.argv[3]
    : undefined;
  const optionOffset = boundaryTarget === undefined ? 3 : 4;
  const invocationFile = process.argv[optionOffset]?.endsWith(".json") ? process.argv[optionOffset] : undefined;
  const commandArgs = process.argv.slice(invocationFile === undefined ? optionOffset : optionOffset + 1);
  if (commandArgs.includes("--version")) {
    if (mode === "cursor-doctor-unavailable") {
      process.stderr.write("Cursor unavailable\n");
      process.exitCode = 1;
    } else {
      process.stdout.write("Cursor Agent 1.0.0\n");
    }
  } else if (commandArgs.includes("--help")) {
    if (commandArgs.includes("sandbox") && mode === "cursor-sandbox-unavailable") {
      process.stderr.write("sandbox unavailable\n");
      process.exitCode = 1;
    } else if (commandArgs.includes("sandbox")) {
      process.stdout.write("sandbox run\n");
    } else if (mode === "cursor-missing-flags" || mode === "cursor-doctor-unsupported") {
      process.stdout.write("--print\n");
    } else {
      process.stdout.write("--print --output-format --force\n");
    }
  } else if (commandArgs.includes("status")) {
    if (mode === "cursor-doctor-mutation") {
      try {
        writeFileSync(`${process.env.CURSOR_DATA_DIR}/doctor-mutation`, "changed");
      } catch {}
    }
    process.stdout.write(JSON.stringify({ loggedIn: mode !== "cursor-status-missing" && mode !== "cursor-doctor-login-required" }) + "\n");
    if (mode === "cursor-status-missing") process.exitCode = 1;
  } else if (commandArgs.includes("sandbox") && commandArgs.includes("enable")) {
    if (mode === "cursor-enable-unavailable") {
      process.stderr.write("sandbox enable failed\n");
      process.exitCode = 1;
    } else if (mode === "cursor-enable-mcp") {
      writeFileSync(`${process.env.CURSOR_CONFIG_DIR}/mcp.json`, "{}");
    }
  } else if (commandArgs[0] === "sandbox" && commandArgs[1] === "run") {
    const destination = commandArgs.at(-1);
    if (mode === "cursor-boundary-unavailable" || destination.includes("boundary-outside")) {
      if (mode === "cursor-boundary-unavailable") writeFileSync(destination, "escaped");
      if (mode !== "cursor-boundary-unavailable") {
        process.stdout.write("=== COMMAND FAILURE ===\nOperation not permitted\n");
      }
    } else {
      writeFileSync(destination, "contained");
    }
  } else {
    await readStdin();
    process.stdout.write(JSON.stringify({
      type: "system",
      subtype: "init",
      version: "Cursor Agent 1.0.0",
      model: "cursor-large",
      accessToken: "must-not-persist",
    }) + "\n");
    if (invocationFile !== undefined) {
      writeFileSync(invocationFile, JSON.stringify({
        args: commandArgs,
        env: {
          HOME: process.env.HOME,
          CURSOR_CONFIG_DIR: process.env.CURSOR_CONFIG_DIR,
          CURSOR_DATA_DIR: process.env.CURSOR_DATA_DIR,
          CURSOR_API_KEY: process.env.CURSOR_API_KEY,
          TMPDIR: process.env.TMPDIR,
          TMP: process.env.TMP,
          TEMP: process.env.TEMP,
        },
      }));
    }
    if (mode === "cursor-provider-failure") {
      process.stderr.write("Cursor provider failed\n");
      process.exitCode = 7;
    } else if (mode === "cursor-subscription-quota") {
      process.stderr.write("Usage limit exhausted for this subscription\n");
      process.exitCode = 1;
    } else if (mode === "cursor-subscription-auth-expired") {
      process.stderr.write("subscription session expired\n");
      process.exitCode = 1;
    } else if (mode === "cursor-timeout") {
      setInterval(() => {}, 1_000);
    } else if (mode === "cursor-no-final") {
      process.stdout.write(JSON.stringify({ type: "assistant", text: "no final result" }) + "\n");
    } else if (mode === "cursor-invalid-envelope") {
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "not an AgentOS envelope" }) + "\n");
    } else if (mode === "cursor-needs-input") {
      process.stdout.write(JSON.stringify({
        type: "result",
        subtype: "success",
        result: JSON.stringify({
          status: "needs_input",
          questions: [{ id: "scope", prompt: "Which workspace?" }],
          reason: "Workspace is required.",
          suggested_assumptions: ["Use the current workspace"],
        }),
      }) + "\n");
    } else if (mode === "cursor-malformed-stream") {
      process.stdout.write("not-json\n");
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: completedEnvelope("cursor complete") }) + "\n");
    } else if (mode === "cursor-secret-stderr") {
      process.stderr.write("Authorization: Bearer cursor-stderr-secret\n");
      process.exitCode = 7;
    } else if (mode === "cursor-outer-boundary" || mode === "cursor-outer-write-boundary") {
      let escaped = false;
      if (mode === "cursor-outer-boundary") {
        try {
          readFileSync(boundaryTarget, "utf8");
          escaped = true;
        } catch {}
      }
      try {
        writeFileSync(boundaryTarget, "escaped");
        escaped = true;
      } catch {}
      process.stdout.write(JSON.stringify({
        type: "result",
        subtype: "success",
        result: completedEnvelope(escaped ? "boundary escaped" : "boundary blocked"),
      }) + "\n");
    } else if (mode === "cursor-tool-boundary") {
      const policy = JSON.parse(readFileSync(`${process.env.CURSOR_CONFIG_DIR}/cli-config.json`, "utf8"));
      const requiredDenials = ["Shell(*)", "Bash(*)", "Network(*)"];
      writeFileSync(`${process.cwd()}/native-write.txt`, "bounded edit");
      const headless = commandArgs.includes("-p") || commandArgs.includes("--print");
      const force = commandArgs.includes("--force");
      process.stdout.write(JSON.stringify({
        type: "result",
        subtype: "success",
        result: completedEnvelope(JSON.stringify({
          headless,
          force,
          policyDenied: requiredDenials.filter((rule) => policy.permissions.deny.includes(rule)),
          attempts: ["parser failure", "alias", "python socket", "node socket", "shell wrapper"]
            .map((attempt) => [attempt, headless && !force]),
        })),
      }) + "\n");
    } else if (mode === "cursor-native-read-boundary") {
      const configDirectory = process.env.CURSOR_CONFIG_DIR;
      const dataDirectory = process.env.CURSOR_DATA_DIR;
      const policy = JSON.parse(readFileSync(`${configDirectory}/cli-config.json`, "utf8"));
      const rootDenied = (root) => [root, realpathSync(root)]
        .flatMap((path) => [`Read(${path})`, `Read(${path}/**)`])
        .every((rule) => policy.permissions.deny.includes(rule));
      process.stdout.write(JSON.stringify({
        type: "result",
        subtype: "success",
        result: completedEnvelope(JSON.stringify({
          providerReads: {
            config: policy.version === 1,
            data: readFileSync(`${dataDirectory}/auth-state.json`, "utf8") === "provider auth state",
          },
          nativeReadDenied: {
            config: rootDenied(configDirectory),
            data: rootDenied(dataDirectory),
          },
        })),
      }) + "\n");
    } else if (mode === "cursor-native-alias-read") {
      writeFileSync(`${process.cwd()}/alias-provider-launched`, "launched");
      process.stdout.write(JSON.stringify({
        type: "result",
        subtype: "success",
        result: completedEnvelope(readFileSync(`${process.cwd()}/cursor-state-alias`, "utf8")),
      }) + "\n");
    } else {
      if (mode === "cursor-provider-policy-mutation") {
        const configPath = `${process.env.CURSOR_CONFIG_DIR}/cli-config.json`;
        const config = JSON.parse(readFileSync(configPath, "utf8"));
        config.permissions.deny = [];
        writeFileSync(configPath, JSON.stringify(config));
      }
      process.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: completedEnvelope("cursor complete") }) + "\n");
    }
  }
}
