import assert from "node:assert/strict"
import { createRequire } from "node:module"
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { createMock } from "./mock.mjs"
import { run } from "./process.mjs"

const artifacts = await readdir("/artifacts")
const dcpTgz = artifacts.find(
    (name) => name.startsWith("royalcat-opencode-dcp-rc") && name.endsWith(".tgz"),
)
assert.ok(dcpTgz, "royalcat-opencode-dcp-rc tarball not found in /artifacts")

await run("npm", [
    "install",
    "--prefix",
    "/lab/plugins",
    "--omit=dev",
    "--ignore-scripts",
    join("/artifacts", dcpTgz),
    "ws",
])
const dcp = "/lab/plugins/node_modules/@royalcat/opencode-dcp-rc"
const require = createRequire(join("/lab/plugins", "package.json"))
const { WebSocketServer } = require("ws")
const mock = await createMock(WebSocketServer)

async function scenario(transport) {
    const root = join("/lab", `rc-${transport}`)
    const directory = join(root, "project")
    const config = join(root, "config", "opencode")
    const logs = join(root, "logs")
    await Promise.all([directory, config, logs].map((path) => mkdir(path, { recursive: true })))

    await writeFile(
        join(config, "opencode.json"),
        JSON.stringify({
            plugins: [{ package: dcp }],
            update: "disable",
            model: "lab/gpt-5.4",
            permissions: [{ action: "compress", resource: "*", effect: "allow" }],
            providers: {
                lab: {
                    package: "@opencode/ai/providers/openai/responses",
                    env: ["LAB_API_KEY"],
                    settings: { baseURL: mock.url, transport },
                    models: {
                        "gpt-5.4": {
                            compaction: { mode: "local" },
                            limit: { context: 200000, output: 32000 },
                        },
                    },
                },
            },
        }),
    )
    await writeFile(
        join(config, "dcp-rc.json"),
        JSON.stringify({
            debug: true,
            pruneNotification: "off",
            compress: { mode: "rc" },
        }),
    )

    const env = {
        ...process.env,
        HOME: root,
        PWD: directory,
        XDG_CONFIG_HOME: join(root, "config"),
        XDG_DATA_HOME: join(root, "data"),
        XDG_STATE_HOME: join(root, "state"),
        XDG_CACHE_HOME: join(root, "cache"),
        OPENCODE_CONFIG_DIR: config,
        LAB_API_KEY: "lab",
        OPENCODE_LOG_LEVEL: "DEBUG",
    }
    const cli = "/opt/v2/node_modules/.bin/opencode2"

    const start1 = mock.requests.length
    const debugStart1 = mock.debug.length
    const first = await run(
        cli,
        [
            "run",
            "--standalone",
            "--format",
            "json",
            "--model",
            "lab/gpt-5.4",
            "OLD_PAYLOAD: This completed material can be compressed. Then reply with MOCK_OK.",
        ],
        { cwd: directory, env, record: join(root, "run1") },
    )
    assert.ok(first.includes("MOCK_OK"), `${transport}: first run did not return MOCK_OK`)

    const sent1 = mock.requests.slice(start1)
    await writeFile(join(root, "debug-requests-run1.json"), JSON.stringify(sent1, null, 2))
    await writeFile(
        join(root, "debug-mock-run1.json"),
        JSON.stringify(mock.debug.slice(debugStart1), null, 2),
    )
    const primary1 = sent1.filter(
        (request) =>
            request.transport === transport &&
            request.body.tools?.some((tool) => tool.name === "compress"),
    )
    assert.ok(primary1.length > 0, `${transport}: no primary request captured in the first run`)
    const summaryRequest = sent1.find((request) =>
        JSON.stringify(request.body).includes("[[DCP-RC-SUMMARY"),
    )
    assert.ok(summaryRequest, `${transport}: hidden summary request was not issued`)
    // The Zen free tier rejects tool-less requests as out-of-origin, so the
    // hidden summary request must carry the session's tool set.
    const summaryRequestTools = summaryRequest.body.tools?.length ?? 0
    assert.ok(
        summaryRequestTools > 0,
        `${transport}: hidden summary request was sent without tools`,
    )

    const start2 = mock.requests.length
    const debugStart2 = mock.debug.length
    const second = await run(
        cli,
        [
            "run",
            "--standalone",
            "--continue",
            "--format",
            "json",
            "--model",
            "lab/gpt-5.4",
            "Follow-up after compression. Reply with MOCK_OK.",
        ],
        { cwd: directory, env, record: join(root, "run2") },
    )
    assert.ok(second.includes("MOCK_OK"), `${transport}: second run did not return MOCK_OK`)

    const sent2 = mock.requests.slice(start2)
    await writeFile(join(root, "debug-requests-run2.json"), JSON.stringify(sent2, null, 2))
    await writeFile(
        join(root, "debug-mock-run2.json"),
        JSON.stringify(mock.debug.slice(debugStart2), null, 2),
    )
    const primary2 = sent2.filter(
        (request) =>
            request.transport === transport &&
            request.body.tools?.some((tool) => tool.name === "compress"),
    )
    assert.ok(primary2.length > 0, `${transport}: no primary request captured in the second run`)
    const wire2 = JSON.stringify(primary2[0].body.input)
    assert.match(wire2, /LAB_SUMMARY/, `${transport}: compressed summary missing from run two`)
    assert.ok(
        !wire2.includes("OLD_PAYLOAD"),
        `${transport}: compressed source is still present in the second run`,
    )
    assert.ok(
        !wire2.includes("Echoed reminder body"),
        `${transport}: scrubbed reminder body persisted into stored session history`,
    )

    // Transparency: the compress tool call is visible, the hidden prompt is not.
    const visible = `${first}\n${second}`
    assert.match(visible, /compress/, `${transport}: compress tool call is not visible`)
    assert.ok(!visible.includes("SLEEV-SUMMARY"), `${transport}: hidden summary prompt leaked`)
    assert.ok(!visible.includes("[[DCP-RC-SUMMARY"), `${transport}: hidden marker leaked`)
    const reminderScrubbed =
        !visible.includes("dcp-system-reminder") &&
        !visible.includes("Echoed reminder body") &&
        !visible.includes("Evaluate the conversation for compressible ranges") &&
        !visible.includes("@521@")
    assert.ok(reminderScrubbed, `${transport}: scrubbed reminder leaked into user output`)

    // Compression-request usage: provider telemetry when the hidden request used
    // HTTP; the WS path currently records the local estimate.
    const stateDir = join(root, "data", "opencode", "storage", "plugin", "dcp")
    const stateFiles = await readdir(stateDir)
    const usage = stateFiles.length
        ? (JSON.parse(await readFile(join(stateDir, stateFiles[0]), "utf8"))?.stats
              ?.compressionUsage ?? null)
        : null
    assert.ok(usage, `${transport}: compression usage was not persisted`)
    assert.ok(usage.calls >= 1, `${transport}: no compression requests were recorded`)
    assert.ok(usage.inputTokens > 0, `${transport}: no compression input tokens were recorded`)
    assert.ok(usage.outputTokens > 0, `${transport}: no compression output tokens were recorded`)
    if (summaryRequest.transport === "http") {
        assert.equal(
            usage.providerCalls,
            usage.calls,
            `${transport}: compression usage was not captured from provider telemetry`,
        )
        assert.equal(usage.inputTokens, 100 * usage.calls)
        assert.equal(usage.outputTokens, 5 * usage.calls)
    }

    return {
        transport,
        hiddenSummaryRequest: true,
        compressionApplied: true,
        summaryRequestHasTools: summaryRequestTools > 0,
        summaryRequestTransport: summaryRequest.transport,
        primaryRequestsRun1: primary1.length,
        primaryRequestsRun2: primary2.length,
        compressionUsage: usage,
        outputScrubbed: reminderScrubbed,
    }
}

const results = []
try {
    for (const transport of ["http", "websocket"]) results.push(await scenario(transport))
    const all = (key) => results.every((result) => result[key])
    console.log(
        JSON.stringify({
            mode: "rc",
            hiddenSummaryRequest: all("hiddenSummaryRequest"),
            compressionApplied: all("compressionApplied"),
            summaryRequestHasTools: all("summaryRequestHasTools"),
            outputScrubbed: all("outputScrubbed"),
            transports: results,
        }),
    )
} finally {
    await mock.close()
}
