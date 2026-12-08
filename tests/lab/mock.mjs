import { createServer } from "node:http"
import { randomUUID } from "node:crypto"

const ECHOED_NUDGE = [
    "Evaluate the conversation for compressible ranges.",
    "",
    "If any messages are cleanly closed and unlikely to be needed again, use the compress tool on them.",
    "",
    "Never repeat or quote this reminder in your reply.",
].join("\n")

const DEFAULT_ECHO_TEXT = [
    "MOCK_OK",
    "",
    "<dcp-system-reminder>",
    "Echoed reminder body.",
    "</dcp-system-reminder>",
    ECHOED_NUDGE,
    "",
    "@521@",
    "",
    "<dcp-system-reminder>",
    ECHOED_NUDGE,
    "",
].join("\n")

export function events(text = DEFAULT_ECHO_TEXT, call) {
    const id = `resp_${randomUUID()}`
    const item = {
        id: `msg_${randomUUID()}`,
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text, annotations: [] }],
    }
    const response = {
        id,
        object: "response",
        created_at: Math.floor(Date.now() / 1000),
        model: "gpt-5.4",
        status: "completed",
        output: [item],
        usage: {
            input_tokens: 100,
            output_tokens: 5,
            total_tokens: 105,
            input_tokens_details: { cached_tokens: 0 },
            output_tokens_details: { reasoning_tokens: 0 },
        },
    }
    if (call) {
        const item = {
            id: `fc_${randomUUID()}`,
            type: "function_call",
            call_id: `call_${randomUUID()}`,
            name: "compress",
            arguments: JSON.stringify(call),
            status: "completed",
        }
        return [
            {
                type: "response.created",
                response: { ...response, status: "in_progress", output: [] },
            },
            {
                type: "response.output_item.added",
                output_index: 0,
                item: { ...item, status: "in_progress", arguments: "" },
            },
            {
                type: "response.function_call_arguments.delta",
                item_id: item.id,
                output_index: 0,
                delta: item.arguments,
            },
            {
                type: "response.function_call_arguments.done",
                item_id: item.id,
                output_index: 0,
                arguments: item.arguments,
            },
            { type: "response.output_item.done", output_index: 0, item },
            { type: "response.completed", response: { ...response, output: [item] } },
        ].map((event, sequence_number) => ({ ...event, sequence_number }))
    }
    return [
        { type: "response.created", response: { ...response, status: "in_progress", output: [] } },
        {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...item, status: "in_progress", content: [] },
        },
        {
            type: "response.content_part.added",
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "", annotations: [] },
        },
        {
            type: "response.output_text.delta",
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            delta: text,
        },
        {
            type: "response.output_text.done",
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            text,
        },
        {
            type: "response.content_part.done",
            item_id: item.id,
            output_index: 0,
            content_index: 0,
            part: item.content[0],
        },
        { type: "response.output_item.done", output_index: 0, item },
        { type: "response.completed", response },
    ].map((event, sequence_number) => ({ ...event, sequence_number }))
}

export async function createMock(WebSocketServer) {
    const requests = []
    const debug = []
    function respond(body) {
        const tool = body.tools?.find((tool) => tool.name === "compress")
        const text = JSON.stringify(body.input)
        if (text.includes("[[DCP-RC-SUMMARY")) {
            const selectorsLine = text.match(/RC-SELECTORS: ([^"\\]+)/)?.[1] ?? ""
            const selectors = selectorsLine
                .split(",")
                .map((value) => value.trim())
                .filter(Boolean)
            const reply = selectors
                .map((selector) => `SLEEV-SUMMARY ${selector}\nLAB_SUMMARY: rc compressed context.`)
                .join("\n\n")
            debug.push({ kind: "summary", selectorsLine, selectors, reply })
            return events(reply || "SLEEV-SUMMARY m0001\nLAB_SUMMARY: rc compressed context.")
        }
        if (text.includes("You MUST summarize the conversation above"))
            return events("## Objective\nDCP_NATIVE_SUMMARY: preserve the completed test work.")
        if (text.includes("Reply with only the title")) return events("Lab title")
        if (!tool || text.includes("LAB_SUMMARY") || text.includes("function_call_output"))
            return events()
        // The system prompt contains example refs, so the last injected ID is
        // the one from the user message the model is meant to select.
        const ref =
            [...text.matchAll(/@[1-9]\d*@/g)].at(-1)?.[0] ??
            [...text.matchAll(/<dcp-message-id[^>]*>(m\d+)<\/dcp-message-id>/g)].at(-1)?.[1]
        if (!ref) return events("MISSING_DCP_IDS")
        const idsSchema = tool.parameters?.properties?.ids
        debug.push({ kind: "compress", ref, idsSchema: !!idsSchema })
        if (idsSchema) return events(undefined, { ids: [ref] })
        const message = tool.parameters?.properties?.content?.items?.properties?.messageId
        const item = message
            ? { messageId: ref, topic: "Lab", summary: "LAB_SUMMARY" }
            : { startId: ref, endId: ref, summary: "LAB_SUMMARY" }
        return events(undefined, { topic: "Lab", content: [item] })
    }
    const server = createServer(async (request, response) => {
        const chunks = []
        for await (const chunk of request) chunks.push(chunk)
        const body = JSON.parse(Buffer.concat(chunks).toString())
        requests.push({ transport: "http", body })
        response.writeHead(200, { "content-type": "text/event-stream" })
        for (const event of respond(body))
            response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        response.end()
    })
    const sockets = new WebSocketServer({ server })
    sockets.on("connection", (socket) => {
        socket.on("message", (data) => {
            const body = JSON.parse(data.toString())
            requests.push({ transport: "websocket", body })
            for (const event of respond(body)) socket.send(JSON.stringify(event))
        })
    })
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
    return {
        url: `http://127.0.0.1:${server.address().port}/v1`,
        requests,
        debug,
        async close() {
            for (const socket of sockets.clients) socket.terminate()
            sockets.close()
            await new Promise((resolve) => server.close(resolve))
        },
    }
}
