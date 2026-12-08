import assert from "node:assert/strict"
import test from "node:test"
import { TURN_NUDGE } from "../lib/prompts/turn-nudge"
import { CONTEXT_LIMIT_NUDGE } from "../lib/prompts/context-limit-nudge"
import { ITERATION_NUDGE } from "../lib/prompts/iteration-nudge"
import { NUDGE_END_LINE, NUDGE_HEAD_LINES, NUDGE_KEEP_LINE } from "../lib/nudge-echoes"
import { Logger } from "../lib/logger"
import {
    AisdkPartScrubber,
    DcpStreamScrubber,
    ProviderPayloadScrubber,
    WebSocketFrameScrubber,
    createSseScrubTransform,
    installResponseScrubHook,
    scrubJsonBody,
    stripAisdkResultContent,
    stripDcpArtifacts,
    wrapScrubResponse,
    type OutputScrubConfig,
} from "../lib/v2/scrub"

const ALL: OutputScrubConfig = { modelOutput: true, messageIds: true }

function streamChunks(scrubber: DcpStreamScrubber, chunks: string[]): string {
    let out = ""
    for (const chunk of chunks) {
        out += scrubber.push(chunk)
    }
    return out + scrubber.flush()
}

test("DcpStreamScrubber removes whole reminder blocks", () => {
    const text = "Before <dcp-system-reminder>\nkeep out\n</dcp-system-reminder> after"
    assert.equal(streamChunks(new DcpStreamScrubber(ALL), [text]), "Before  after")
})

test("DcpStreamScrubber removes tags split across chunk boundaries", () => {
    const text = "start <dcp-system-reminder>hidden</dcp-system-reminder> end"
    for (let split = 0; split <= text.length; split += 1) {
        const out = streamChunks(new DcpStreamScrubber(ALL), [
            text.slice(0, split),
            text.slice(split),
        ])
        assert.equal(out, "start  end", `split at ${split}`)
    }
})

test("DcpStreamScrubber matches tags case-insensitively", () => {
    assert.equal(
        streamChunks(new DcpStreamScrubber(ALL), [
            "a <DCP-System-Reminder>hidden</Dcp-Whatever> b",
        ]),
        "a  b",
    )
})

test("DcpStreamScrubber drops unpaired tags and releases an unfinished body", () => {
    assert.equal(
        streamChunks(new DcpStreamScrubber(ALL), ["a <dcp-message-id>m0042</dcp-message-id> b"]),
        "a  b",
    )
    assert.equal(streamChunks(new DcpStreamScrubber(ALL), ["a <dcp-message-id>tail"]), "a tail")
    assert.equal(streamChunks(new DcpStreamScrubber(ALL), ["a <dcp"]), "a ")
    assert.equal(streamChunks(new DcpStreamScrubber(ALL), ["a </dcp"]), "a ")
})

test("DcpStreamScrubber fails open when no closing tag arrives", () => {
    const out = streamChunks(new DcpStreamScrubber(ALL), [`<dcp-x>${"y".repeat(9000)}`])
    assert.equal(out, "y".repeat(9000))
})

test("DcpStreamScrubber removes line-standalone compact ids", () => {
    assert.equal(streamChunks(new DcpStreamScrubber(ALL), ["hello\n@521@\nworld"]), "hello\nworld")
    assert.equal(
        streamChunks(new DcpStreamScrubber(ALL), ["hello\n@blocked@ [medium] \nworld"]),
        "hello\nworld",
    )
    assert.equal(
        streamChunks(new DcpStreamScrubber(ALL), ["hello @521@ world"]),
        "hello @521@ world",
    )
    assert.equal(streamChunks(new DcpStreamScrubber(ALL), ["@b12@\n"]), "")
    assert.equal(streamChunks(new DcpStreamScrubber(ALL), ["@521@ x"]), "@521@ x")
})

test("DcpStreamScrubber removes compact ids split across chunks", () => {
    const text = "a\n@521@\nb"
    for (let split = 1; split < text.length; split += 1) {
        const out = streamChunks(new DcpStreamScrubber(ALL), [
            text.slice(0, split),
            text.slice(split),
        ])
        assert.equal(out, "a\nb", `split at ${split}`)
    }
})

test("DcpStreamScrubber flush drops complete ids and keeps incomplete ones", () => {
    assert.equal(streamChunks(new DcpStreamScrubber(ALL), ["hello\n@52@"]), "hello\n")
    assert.equal(streamChunks(new DcpStreamScrubber(ALL), ["hello\n@52"]), "hello\n@52")
})

test("scrub config toggles each behavior independently", () => {
    const tagsOnly: OutputScrubConfig = { modelOutput: true, messageIds: false }
    const idsOnly: OutputScrubConfig = { modelOutput: false, messageIds: true }
    assert.equal(streamChunks(new DcpStreamScrubber(tagsOnly), ["<dcp-x>hi</dcp-x>\n@7@"]), "\n@7@")
    assert.equal(
        streamChunks(new DcpStreamScrubber(idsOnly), ["<dcp-x>hi</dcp-x>\n@7@"]),
        "<dcp-x>hi</dcp-x>\n",
    )
})

test("stripDcpArtifacts removes tags and id-only lines statelessly", () => {
    assert.equal(stripDcpArtifacts("a <dcp-x>b</dcp-x> c\n@9@\nd", ALL), "a  c\nd")
    assert.equal(stripDcpArtifacts("inline @9@ stays", ALL), "inline @9@ stays")
    assert.equal(stripDcpArtifacts("@9@", ALL), "")
    assert.equal(
        stripDcpArtifacts("<dcp-x>b</dcp-x>", { modelOutput: false, messageIds: true }),
        "<dcp-x>b</dcp-x>",
    )
})

test("ProviderPayloadScrubber handles OpenAI Responses events", () => {
    const scrubber = new ProviderPayloadScrubber(ALL)
    const first = {
        type: "response.output_text.delta",
        item_id: "i1",
        output_index: 0,
        content_index: 0,
        delta: "hello <dcp-sys",
    }
    assert.equal(scrubber.scrub(first), true)
    assert.equal(first.delta, "hello ")
    const second = {
        type: "response.output_text.delta",
        item_id: "i1",
        output_index: 0,
        content_index: 0,
        delta: "tem>x</dcp-system> world",
    }
    assert.equal(scrubber.scrub(second), true)
    assert.equal(second.delta, " world")

    const done = {
        type: "response.output_text.done",
        item_id: "i1",
        text: "a <dcp-x>b</dcp-x>",
    }
    assert.equal(scrubber.scrub(done), true)
    assert.equal(done.text, "a ")

    const args = {
        type: "response.function_call_arguments.delta",
        item_id: "f1",
        delta: '{"path":"<dcp-x>"}',
    }
    assert.equal(scrubber.scrub(args), false)
    assert.equal(args.delta, '{"path":"<dcp-x>"}')

    const item = {
        type: "response.output_item.done",
        item: { type: "message", content: [{ type: "output_text", text: "x\n@5@\ny" }] },
    }
    assert.equal(scrubber.scrub(item), true)
    assert.equal(item.item.content[0]!.text, "x\ny")

    const completed = {
        type: "response.completed",
        response: {
            output: [
                {
                    type: "message",
                    content: [{ type: "output_text", text: "done <dcp-a>x</dcp-a>" }],
                },
            ],
        },
    }
    assert.equal(scrubber.scrub(completed), true)
    assert.equal(completed.response.output[0]!.content[0]!.text, "done ")
})

test("ProviderPayloadScrubber handles Anthropic events", () => {
    const scrubber = new ProviderPayloadScrubber(ALL)
    const first = {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "a\n@12" },
    }
    assert.equal(scrubber.scrub(first), true)
    assert.equal(first.delta.text, "a\n")
    const second = {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "@\nb" },
    }
    assert.equal(scrubber.scrub(second), true)
    assert.equal(second.delta.text, "b")

    const thinking = {
        type: "content_block_delta",
        index: 1,
        delta: { type: "thinking_delta", thinking: "x <dcp-a>y</dcp-a>z" },
    }
    assert.equal(scrubber.scrub(thinking), true)
    assert.equal(thinking.delta.thinking, "x z")

    const tool = {
        type: "content_block_delta",
        index: 2,
        delta: { type: "input_json_delta", partial_json: "<dcp-x>" },
    }
    assert.equal(scrubber.scrub(tool), false)
    assert.equal(tool.delta.partial_json, "<dcp-x>")

    const full = {
        type: "message",
        content: [
            { type: "text", text: "hi <dcp-a>x</dcp-a>" },
            { type: "thinking", thinking: "t <dcp-a>y</dcp-a>" },
        ],
    }
    assert.equal(scrubber.scrub(full), true)
    assert.equal(full.content[0]!.text, "hi ")
    assert.equal(full.content[1]!.thinking, "t ")
})

test("ProviderPayloadScrubber handles OpenAI chat events", () => {
    const scrubber = new ProviderPayloadScrubber(ALL)
    const delta = { choices: [{ index: 0, delta: { content: "ok <dcp-a>no</dcp-a>" } }] }
    assert.equal(scrubber.scrub(delta), true)
    assert.equal(delta.choices[0]!.delta.content, "ok ")

    const reasoning = { choices: [{ index: 0, delta: { reasoning_content: "@3@\n" } }] }
    assert.equal(scrubber.scrub(reasoning), true)
    assert.equal(reasoning.choices[0]!.delta.reasoning_content, "")

    const full = { choices: [{ index: 0, message: { content: "a <dcp-x>b</dcp-x>" } }] }
    assert.equal(scrubber.scrub(full), true)
    assert.equal(full.choices[0]!.message.content, "a ")

    const tool = {
        choices: [{ index: 0, delta: { tool_calls: [{ function: { arguments: "<dcp-x>" } }] } }],
    }
    assert.equal(scrubber.scrub(tool), false)
    assert.equal(tool.choices[0]!.delta.tool_calls[0]!.function.arguments, "<dcp-x>")
})

test("ProviderPayloadScrubber handles Google parts", () => {
    const scrubber = new ProviderPayloadScrubber(ALL)
    const payload = {
        candidates: [{ content: { parts: [{ text: "x\n@1@\ny" }] }, finishReason: "STOP" }],
    }
    assert.equal(scrubber.scrub(payload), true)
    assert.equal(payload.candidates[0]!.content.parts[0]!.text, "x\ny")
})

async function runTransform(stream: any, chunks: string[]): Promise<string> {
    const writer = stream.writable.getWriter()
    const reader = stream.readable.getReader()
    const decoder = new TextDecoder()
    let out = ""
    const reading = (async () => {
        for (;;) {
            const { done, value } = await reader.read()
            if (done) {
                break
            }
            out += decoder.decode(value, { stream: true })
        }
        out += decoder.decode()
    })()
    for (const chunk of chunks) {
        await writer.write(new TextEncoder().encode(chunk))
    }
    await writer.close()
    await reading
    return out
}

test("sse scrub transform scrubs recognized events and passes others through", async () => {
    const events = [
        'event: message\ndata: {"type":"response.output_text.delta","item_id":"i1","output_index":0,"content_index":0,"delta":"<dcp-system-reminder>hi"}\n\n',
        'data: {"type":"response.output_text.delta","item_id":"i1","output_index":0,"content_index":0,"delta":"</dcp-system-reminder> done"}\n\n',
        'data: {"type":"response.function_call_arguments.delta","delta":"<dcp-x>"}\n\n',
        "data: [DONE]\n\n",
    ].join("")
    const mid = Math.floor(events.length / 2)
    const out = await runTransform(createSseScrubTransform(ALL), [
        events.slice(0, mid),
        events.slice(mid),
    ])
    assert.ok(!out.includes("dcp-system-reminder"))
    assert.ok(out.includes('"delta":" done"'))
    assert.ok(out.includes('"delta":"<dcp-x>"'))
    assert.ok(out.includes("data: [DONE]"))
    assert.ok(out.includes("event: message"))
})

test("sse scrub transform passes malformed payloads through unchanged", async () => {
    const input = "data: {oops\n\ndata: [DONE]\n\n"
    const out = await runTransform(createSseScrubTransform(ALL), [input])
    assert.equal(out, input)
})

test("sse scrub transform handles CRLF boundaries", async () => {
    const input = 'data: {"choices":[{"index":0,"delta":{"content":"<dcp-x>a</dcp-x> b"}}]}\r\n\r\n'
    const out = await runTransform(createSseScrubTransform(ALL), [input])
    assert.ok(!out.includes("dcp-x"))
    assert.ok(out.includes('"content":" b"'))
    assert.ok(out.endsWith("\r\n\r\n"))
})

test("scrubJsonBody scrubs non-streamed JSON payloads", () => {
    const body = JSON.stringify({
        choices: [{ message: { content: "hi <dcp-a>x</dcp-a>", role: "assistant" } }],
    })
    const out = scrubJsonBody(body, ALL)
    assert.equal(JSON.parse(out).choices[0].message.content, "hi ")
    assert.equal(scrubJsonBody('{"nested":true}', ALL), '{"nested":true}')
    assert.equal(scrubJsonBody("not json", ALL), "not json")
})

test("wrapScrubResponse keeps status and drops content-length", async () => {
    const original = new Response(
        JSON.stringify({
            choices: [{ message: { role: "assistant", content: "a <dcp-x>b</dcp-x> c" } }],
        }),
        {
            status: 201,
            statusText: "Created",
            headers: { "content-type": "application/json", "x-test": "1" },
        },
    )
    const wrapped = wrapScrubResponse(original, ALL)
    assert.notEqual(wrapped, original)
    assert.equal(wrapped.status, 201)
    assert.equal(wrapped.statusText, "Created")
    assert.equal(wrapped.headers.get("content-length"), null)
    assert.equal(wrapped.headers.get("x-test"), "1")
    assert.equal((await wrapped.json()).choices[0].message.content, "a  c")

    const binary = new Response("abc", { headers: { "content-type": "application/octet-stream" } })
    assert.equal(wrapScrubResponse(binary, ALL), binary)
})

test("AisdkPartScrubber scrubs deltas and flushes leftovers", () => {
    const scrubber = new AisdkPartScrubber(ALL)
    const first = scrubber.process({ type: "text-delta", id: "t1", text: "a\n@5" })
    assert.equal(first.length, 1)
    assert.equal(first[0].text, "a\n")
    const second = scrubber.process({ type: "text-delta", id: "t1", text: "@\nb" })
    assert.equal(second.length, 1)
    assert.equal(second[0].text, "b")
    const end = scrubber.process({ type: "text-end", id: "t1" })
    assert.deepEqual(end, [{ type: "text-end", id: "t1" }])

    const reasoning = scrubber.process({
        type: "reasoning-delta",
        id: "r1",
        text: "x <dcp-a>y</dcp-a>z",
    })
    assert.equal(reasoning[0].text, "x z")

    const tool = scrubber.process({ type: "tool-input-delta", id: "x", delta: "<dcp-x>" })
    assert.deepEqual(tool, [{ type: "tool-input-delta", id: "x", delta: "<dcp-x>" }])
})

test("AisdkPartScrubber re-emits held text before the end event", () => {
    const scrubber = new AisdkPartScrubber(ALL)
    const delta = scrubber.process({ type: "text-delta", id: "t2", text: "tail\n@9" })
    assert.equal(delta[0].text, "tail\n")
    const end = scrubber.process({ type: "text-end", id: "t2", text: "tail\n@9" })
    assert.equal(end.length, 2)
    assert.equal(end[0].type, "text-delta")
    assert.equal(end[0].text, "@9")
    assert.equal(end[1].type, "text-end")
    assert.equal(end[1].text, "tail\n@9")
})

test("stripAisdkResultContent leaves tool calls untouched", () => {
    const result = {
        content: [
            { type: "text", text: "a <dcp-x>b</dcp-x>" },
            { type: "tool-call", input: "<dcp-x>" },
        ],
    }
    stripAisdkResultContent(result, ALL)
    assert.equal(result.content[0]!.text, "a ")
    assert.equal(result.content[1]!.input, "<dcp-x>")
})

function hookRegistry() {
    const hooks = new Map<string, Array<(event: any) => any>>()
    const ctx = {
        session: {
            hook: async (name: string, fn: (event: any) => any) => {
                hooks.set(name, [...(hooks.get(name) ?? []), fn])
            },
        },
    } as any
    return { hooks, ctx }
}

test("installResponseScrubHook wraps HTTP and WebSocket output", async () => {
    const { hooks, ctx } = hookRegistry()
    await installResponseScrubHook(ctx, { modelOutput: true, messageIds: false }, new Logger(false))
    assert.equal(hooks.get("http.response")?.length, 1)
    assert.equal(hooks.get("experimental.ws.handshake")?.length, 1)
    assert.equal(hooks.get("experimental.ws.receive")?.length, 1)

    const original = new Response(JSON.stringify({ output_text: "hi <dcp-x>bye</dcp-x>" }), {
        headers: { "content-type": "application/json" },
    })
    const event: any = { response: original }
    await hooks.get("http.response")![0]!(event)
    assert.notEqual(event.response, original)
    assert.equal((await event.response.json()).output_text, "hi ")

    const ws = hooks.get("experimental.ws.receive")![0]!
    const frame: any = {
        sessionID: "ses_a",
        frame: JSON.stringify({
            type: "response.output_text.delta",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            delta: "hi <dcp-x>bye</dcp-x>",
        }),
    }
    await ws(frame)
    assert.equal(JSON.parse(frame.frame).delta, "hi ")

    const unchanged: any = { sessionID: "ses_a", frame: "not json" }
    await ws(unchanged)
    assert.equal(unchanged.frame, "not json")

    const disabled = hookRegistry()
    await installResponseScrubHook(
        disabled.ctx,
        { modelOutput: false, messageIds: false },
        new Logger(false),
    )
    assert.equal(disabled.hooks.size, 0)
})

test("WebSocketFrameScrubber removes reminder blocks and id lines from Responses frames", () => {
    const scrubber = new WebSocketFrameScrubber(ALL)
    const text = `MOCK_OK\n\n${TURN_NUDGE}\n\n@521@`
    const replaced = scrubber.scrub(
        "ses_a",
        JSON.stringify({
            type: "response.output_text.delta",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            delta: text,
        }),
    )
    assert.ok(replaced)
    const delta = JSON.parse(replaced!).delta
    assert.ok(delta.startsWith("MOCK_OK"))
    assert.equal(delta.includes("dcp-system-reminder"), false)
    assert.equal(delta.includes("@521@"), false)
})

test("WebSocketFrameScrubber keeps tag state across frames and sessions", () => {
    const scrubber = new WebSocketFrameScrubber(ALL)
    const first = scrubber.scrub(
        "ses_a",
        JSON.stringify({
            type: "response.output_text.delta",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            delta: "MOCK_OK\n\n<dcp-system-rem",
        }),
    )
    assert.ok(first)
    assert.equal(JSON.parse(first!).delta, "MOCK_OK\n\n")

    // A different session is unaffected by the partial tag held for ses_a.
    assert.equal(
        scrubber.scrub(
            "ses_b",
            JSON.stringify({
                type: "response.output_text.delta",
                item_id: "msg_2",
                output_index: 0,
                content_index: 0,
                delta: "plain text",
            }),
        ),
        undefined,
    )

    const second = scrubber.scrub(
        "ses_a",
        JSON.stringify({
            type: "response.output_text.delta",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            delta: "inder>\nbody\n</dcp-system-reminder>\n\n@521@",
        }),
    )
    if (second) {
        assert.equal(JSON.parse(second).delta.includes("dcp-system-reminder"), false)
        assert.equal(JSON.parse(second).delta.includes("@521@"), false)
    }

    // The handshake reset drops the held state.
    scrubber.reset("ses_a")
    assert.equal(
        scrubber.scrub(
            "ses_a",
            JSON.stringify({
                type: "response.output_text.delta",
                item_id: "msg_1",
                output_index: 0,
                content_index: 0,
                delta: "plain text",
            }),
        ),
        undefined,
    )
})

test("WebSocketFrameScrubber scrubs reasoning and refusal frames", () => {
    const scrubber = new WebSocketFrameScrubber(ALL)
    const reasoning = scrubber.scrub(
        "ses_a",
        JSON.stringify({
            type: "response.reasoning.delta",
            item_id: "rs_1",
            output_index: 0,
            delta: `think <dcp-system-reminder>hidden</dcp-system-reminder> done`,
        }),
    )
    assert.ok(reasoning)
    assert.equal(JSON.parse(reasoning!).delta.includes("hidden"), false)

    const reasoningDone = scrubber.scrub(
        "ses_a",
        JSON.stringify({
            type: "response.reasoning.done",
            item_id: "rs_1",
            output_index: 0,
            text: `done <dcp-x>hidden</dcp-x>`,
        }),
    )
    assert.ok(reasoningDone)
    assert.equal(JSON.parse(reasoningDone!).text, "done ")

    const refusal = scrubber.scrub(
        "ses_a",
        JSON.stringify({
            type: "response.refusal.delta",
            item_id: "msg_2",
            output_index: 0,
            delta: "no <dcp-x>hidden</dcp-x>",
        }),
    )
    assert.ok(refusal)
    assert.equal(JSON.parse(refusal!).delta.includes("hidden"), false)
})

test("WebSocketFrameScrubber scrubs a complete Responses stream", () => {
    const scrubber = new WebSocketFrameScrubber(ALL)
    const text = [
        "MOCK_OK",
        "",
        "<dcp-system-reminder>",
        "Echoed reminder body.",
        "</dcp-system-reminder>",
        "",
        "@521@",
    ].join("\n")
    const events = [
        { type: "response.created", response: { status: "in_progress", output: [] } },
        {
            type: "response.output_item.added",
            output_index: 0,
            item: { id: "msg_1", type: "message", content: [] },
        },
        {
            type: "response.content_part.added",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
        },
        {
            type: "response.output_text.delta",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            delta: text,
        },
        {
            type: "response.output_text.done",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            text,
        },
        {
            type: "response.content_part.done",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text, annotations: [] },
        },
        {
            type: "response.output_item.done",
            output_index: 0,
            item: {
                id: "msg_1",
                type: "message",
                role: "assistant",
                status: "completed",
                content: [{ type: "output_text", text, annotations: [] }],
            },
        },
        {
            type: "response.completed",
            response: {
                status: "completed",
                output: [
                    {
                        id: "msg_1",
                        type: "message",
                        role: "assistant",
                        status: "completed",
                        content: [{ type: "output_text", text, annotations: [] }],
                    },
                ],
            },
        },
    ]
    const visible: string[] = []
    for (const event of events) {
        const frame = scrubber.scrub("ses_a", JSON.stringify(event))
        if (!frame) {
            continue
        }
        const parsed = JSON.parse(frame)
        if (parsed.delta) visible.push(parsed.delta)
        if (parsed.text) visible.push(parsed.text)
        if (parsed.part?.text) visible.push(parsed.part.text)
        if (parsed.item?.content?.[0]?.text) visible.push(parsed.item.content[0].text)
        if (parsed.response?.output?.[0]?.content?.[0]?.text) {
            visible.push(parsed.response.output[0].content[0].text)
        }
    }
    const joined = visible.join("\n")
    assert.ok(joined.includes("MOCK_OK"))
    assert.equal(joined.includes("dcp-system-reminder"), false)
    assert.equal(joined.includes("Echoed reminder body"), false)
    assert.equal(joined.includes("@521@"), false)
})

test("WebSocketFrameScrubber leaves tool arguments and malformed frames alone", () => {
    const scrubber = new WebSocketFrameScrubber(ALL)
    const tool = JSON.stringify({
        type: "response.function_call_arguments.delta",
        item_id: "fc_1",
        output_index: 0,
        delta: "<dcp-system-reminder>keep</dcp-system-reminder>",
    })
    assert.equal(scrubber.scrub("ses_a", tool), undefined)
    assert.equal(scrubber.scrub("ses_a", "not json"), undefined)
    assert.equal(scrubber.scrub("ses_a", JSON.stringify(["array"])), undefined)
    assert.equal(
        scrubber.scrub("ses_a", JSON.stringify({ type: "response.created", response: {} })),
        undefined,
    )
})

const TURN_BODY = TURN_NUDGE.replace(/<\/?dcp[^>]*>/g, "").trim()
const CONTEXT_BODY = CONTEXT_LIMIT_NUDGE.replace(/<\/?dcp[^>]*>/g, "").trim()
const GUIDANCE = [
    "Compressed block context:",
    "- Active compressed blocks in this session: 20 (@b2@, @b3@)",
    "- Compressed blocks can be used as selection boundaries: include a block ID (or a range spanning it) to merge its summary into a new summary and retire the old block.",
].join("\n")

test("DcpStreamScrubber drops an unterminated nudge body instead of leaking it", () => {
    const text = `<dcp-system-reminder>\n${(TURN_BODY + "\n\n" + GUIDANCE + "\n\n").repeat(40)}`
    const out = streamChunks(new DcpStreamScrubber(ALL), [text])
    assert.equal(out.includes("Evaluate the conversation"), false)
    assert.equal(out.includes("Compressed block context"), false)
    assert.equal(out.includes("Never repeat or quote"), false)
})

test("DcpStreamScrubber drops untagged nudge echoes and repeated guidance", () => {
    const text = "the answer\n\n" + TURN_BODY + "\n\n" + (GUIDANCE + "\n\n").repeat(30)
    const out = streamChunks(new DcpStreamScrubber(ALL), [text])
    assert.equal(out.includes("Evaluate the conversation"), false)
    assert.equal(out.includes("Compressed block context"), false)
    assert.ok(out.startsWith("the answer\n\n"))
})

test("DcpStreamScrubber drops untagged context-limit echoes", () => {
    const out = streamChunks(new DcpStreamScrubber(ALL), ["done\n" + CONTEXT_BODY + "\n"])
    assert.equal(out.includes("MAX CONTEXT LIMIT REACHED"), false)
    assert.equal(out.includes("Never repeat or quote"), false)
    assert.ok(out.startsWith("done\n"))
})

test("nudge echo scrubbing is independent of chunk boundaries", () => {
    const text = "lead\n\n" + TURN_BODY + "\n\n" + (GUIDANCE + "\n\n").repeat(11) + "tail\n"
    const whole = streamChunks(new DcpStreamScrubber(ALL), [text])
    for (const size of [1, 2, 3, 7, 13, 64, 255]) {
        const chunks: string[] = []
        for (let i = 0; i < text.length; i += size) {
            chunks.push(text.slice(i, i + size))
        }
        assert.equal(streamChunks(new DcpStreamScrubber(ALL), chunks), whole, `chunk ${size}`)
    }
    assert.ok(whole.startsWith("lead\n\n"))
    assert.ok(whole.endsWith("tail\n"))
})

test("stripDcpArtifacts removes untagged nudge echoes statelessly", () => {
    const text = "a\n" + TURN_BODY + "\n\n" + GUIDANCE + "\n\n" + "b\n"
    const out = stripDcpArtifacts(text, ALL)
    assert.equal(out.includes("Evaluate the conversation"), false)
    assert.equal(out.includes("Compressed block context"), false)
    assert.ok(out.startsWith("a\n"))
    assert.ok(out.endsWith("b\n"))
})

test("nudge echo scrubbing keeps prose that merely mentions the lines", () => {
    const text =
        "Evaluate the conversation for compressible ranges. That is the nudge's first line.\nCompressed block context: stored per session.\n"
    assert.equal(stripDcpArtifacts(text, ALL), text)
    assert.equal(streamChunks(new DcpStreamScrubber(ALL), [text]), text)
})

test("tag-only config leaves untagged nudge echoes untouched", () => {
    const text = TURN_BODY + "\n\n" + GUIDANCE + "\n"
    assert.equal(
        streamChunks(new DcpStreamScrubber({ modelOutput: false, messageIds: true }), [text]),
        text,
    )
})

test("nudge echo patterns track the bundled prompts", () => {
    const lines = (prompt: string) =>
        prompt
            .replace(/<\/?dcp[^>]*>/g, "")
            .split("\n")
            .map((line) => line.trim())
            .filter(Boolean)
    const turn = lines(TURN_NUDGE)
    const iteration = lines(ITERATION_NUDGE)
    const contextLimit = lines(CONTEXT_LIMIT_NUDGE)
    assert.deepEqual([...NUDGE_HEAD_LINES], [turn[0], iteration[0], contextLimit[0]])
    assert.equal(NUDGE_END_LINE, turn[turn.length - 1])
    assert.equal(NUDGE_END_LINE, iteration[iteration.length - 1])
    assert.equal(NUDGE_END_LINE, contextLimit[contextLimit.length - 1])
    assert.ok(NUDGE_KEEP_LINE.length > 0)
})

test("nudge echo scrubbing tolerates a mangled guidance bullet", () => {
    const mangled = [
        "Compressed block context:",
        "- Active compressed blocks in a block ID (or a range spanning it) to merge its summary.",
        "- If the target content is still actively in progress, do not compress it yet.",
    ].join("\n")
    const out = streamChunks(new DcpStreamScrubber(ALL), ["a\n" + mangled + "\nb\n"])
    assert.equal(out.includes("Compressed block context"), false)
    assert.equal(out.includes("Active compressed blocks"), false)
    assert.ok(out.startsWith("a\n"))
    assert.ok(out.endsWith("b\n"))
})
