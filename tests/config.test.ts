import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import test from "node:test"

const root = mkdtempSync(join(tmpdir(), "dcp-config-"))
process.env.XDG_DATA_HOME = join(root, "data")
process.env.XDG_CONFIG_HOME = join(root, "config")
process.env.OPENCODE_CONFIG_DIR = join(root, "config", "opencode")
test.after(() => rmSync(root, { recursive: true, force: true }))

const { getConfig, getInvalidConfigKeys, validateConfigTypes } = await import("../lib/config")

test("subagent cutoff config keys are valid", () => {
    const invalid = getInvalidConfigKeys({
        compress: {
            subagentMaxContextLimit: "90%",
            subagentMinContextLimit: 50000,
            subagentModelMaxLimits: { "provider/model": "95%" },
            subagentModelMinLimits: { "provider/model": 60000 },
        },
    })
    assert.deepEqual(invalid, [])
})

test("subagent cutoff values are type-checked", () => {
    assert.deepEqual(
        validateConfigTypes({
            compress: {
                subagentMaxContextLimit: "90%",
                subagentMinContextLimit: 50000,
                subagentModelMaxLimits: { "provider/model": "95%" },
                subagentModelMinLimits: { "provider/model": 60000 },
            },
        }),
        [],
    )

    const errors = validateConfigTypes({
        compress: {
            subagentMaxContextLimit: "90",
            subagentMinContextLimit: true,
            subagentModelMaxLimits: [],
            subagentModelMinLimits: { "provider/model": "bad" },
        },
    })
    assert.deepEqual(
        errors.map((error) => error.key),
        [
            "compress.subagentMaxContextLimit",
            "compress.subagentMinContextLimit",
            "compress.subagentModelMaxLimits",
            "compress.subagentModelMinLimits.provider/model",
        ],
    )
})

test("default config enables subagents with larger subagent cutoffs", () => {
    const config = getConfig({
        directory: join(root, "project"),
        client: { tui: { showToast: () => {} } },
    })

    assert.equal(config.experimental.allowSubAgents, true)
    assert.equal(config.compress.maxContextLimit, "80%")
    assert.equal(config.compress.minContextLimit, "20%")
    assert.equal(config.compress.subagentMaxContextLimit, "90%")
    assert.equal(config.compress.subagentMinContextLimit, "50%")
})
