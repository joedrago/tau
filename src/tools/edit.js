import { readFile } from "node:fs/promises"
import { applyEdits, applyReplacementsToOriginal, describeReplacements, normalizeToLF, splitBom } from "../edit-match.js"
import { checkWritePath } from "../policy.js"
import { TinDenied } from "../run.js"
import { writeChecked } from "./write.js"

function isSingleEdit(value) {
    return !!value && typeof value === "object" && typeof value.oldText === "string" && typeof value.newText === "string"
}

/**
 * Accept the shapes models send instead of the documented one, as pi does: `edits`
 * as a JSON string, a single edit object instead of an array of one, or a bare
 * top-level oldText/newText pair.
 */
function prepare(input) {
    const args = { ...input }
    if (typeof args.edits === "string") {
        try {
            const parsed = JSON.parse(args.edits)
            if (Array.isArray(parsed)) args.edits = parsed
            else if (isSingleEdit(parsed)) args.edits = [parsed]
        } catch {
            // Left as it is; the schema check says what is wrong with it.
        }
    } else if (isSingleEdit(args.edits)) {
        args.edits = [args.edits]
    }
    if (typeof args.oldText === "string" && typeof args.newText === "string") {
        args.edits = [...(Array.isArray(args.edits) ? args.edits : []), { oldText: args.oldText, newText: args.newText }]
        delete args.oldText
        delete args.newText
    }
    return args
}

export const edit = {
    name: "edit",
    snippet: "Make precise file edits with exact text replacement, including multiple disjoint edits in one call",
    guidelines: [
        "Use edit for targeted changes. Batch changes to one file in a single call.",
        "Each edits[].oldText must exactly and uniquely match the original file. Keep matches short and non-overlapping; merge nearby changes without including large unchanged regions."
    ],
    description:
        "Edit a single file using exact text replacement. Every edits[].oldText must match a unique, non-overlapping region of the original file. If two changes affect the same block or nearby lines, merge them into one edit instead of emitting overlapping edits. Do not include large unchanged regions just to connect distant changes.",
    parameters: {
        type: "object",
        properties: {
            path: { type: "string", description: "Path to the file to edit (relative or absolute)" },
            edits: {
                type: "array",
                description:
                    "One or more targeted replacements. Each edit is matched against the original file, not incrementally. Do not include overlapping or nested edits. If two changes touch the same block or nearby lines, merge them into one edit instead.",
                items: {
                    type: "object",
                    properties: {
                        oldText: {
                            type: "string",
                            description:
                                "Exact text for one targeted replacement. It must be unique in the original file and must not overlap with any other edits[].oldText in the same call."
                        },
                        newText: { type: "string", description: "Replacement text for this targeted edit." }
                    },
                    required: ["oldText", "newText"]
                }
            }
        },
        required: ["path", "edits"]
    },
    prepare,

    summarize(args) {
        const count = Array.isArray(args.edits) ? args.edits.length : 0
        return `${args.path} (${count} ${count === 1 ? "block" : "blocks"})`
    },

    async execute(args, ctx) {
        if (args.edits.length === 0) throw new Error("edits must contain at least one replacement.")

        // Checked before reading, so a denied edit says why it was denied rather than
        // whatever reading the file had to say.
        const gate = checkWritePath(args.path, ctx.policy, ctx.cwd)
        if (!gate.allow) throw new TinDenied(gate.reason)

        let raw
        try {
            raw = await readFile(gate.target, "utf8")
        } catch (error) {
            throw new Error(
                `Could not edit file: ${args.path}. ${error.code === "ENOENT" ? "It does not exist." : error.message}`
            )
        }

        // The model will not include an invisible BOM in oldText, so it is set aside
        // for matching and put back after.
        const { bom, text } = splitBom(raw)
        const normalized = normalizeToLF(text)
        const { baseContent, newContent, replacements } = applyEdits(normalized, args.edits, args.path)

        // Splice into the original text, so untouched lines keep their line endings.
        const final = bom + (text === normalized ? newContent : applyReplacementsToOriginal(text, replacements))
        writeChecked(args.path, final, ctx)

        return {
            content: `Successfully replaced ${args.edits.length} block(s) in ${args.path}.`,
            diff: describeReplacements(baseContent, replacements)
        }
    }
}
