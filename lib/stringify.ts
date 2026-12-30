const DATA_URI = /^data:([^;,]*)[^,]*;base64,/

/**
 * JSON.stringify for text that is summarized, stored or token-counted. Tool
 * results can carry files inline (screenshots, PDFs); encoded as text, one image
 * costs hundreds of thousands of tokens and means nothing to the reader. The
 * payload is replaced by a marker and its siblings (mime, name) are kept.
 */
export function stringifyWithoutMedia(value: unknown, space?: number): string {
    return JSON.stringify(
        value,
        function (this: any, key, item) {
            if (typeof item === "string") {
                const match = DATA_URI.exec(item)
                if (match) return `[${match[1] || "file"} omitted]`
            }
            if (key === "data" && item) {
                const mime = this.mime ?? this.mimeType ?? this.mediaType
                if (typeof mime === "string") return `[${mime} omitted]`
            }
            return item
        },
        space,
    )
}
