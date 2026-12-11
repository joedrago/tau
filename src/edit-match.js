/*
 * How `edit` finds the text it was asked to replace. Ported from pi's edit-diff, so
 * the model's edits land the same way they did there: an exact match first, then a
 * forgiving one that ignores trailing whitespace and treats curly quotes, Unicode
 * dashes and odd spaces as their ASCII selves. Each oldText must be unique, edits
 * may not overlap, and every edit is matched against the original file rather than
 * against the result of the one before it.
 */

export function normalizeToLF(text) {
    return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n")
}

/** Split off a leading byte order mark, which no model will ever put in oldText. */
export function splitBom(text) {
    return text.startsWith("\uFEFF") ? { bom: "\uFEFF", text: text.slice(1) } : { bom: "", text }
}

/**
 * The forgiving form used when an exact match fails: NFKC, no trailing whitespace on
 * any line, and ASCII in place of smart quotes, Unicode dashes and special spaces.
 */
export function normalizeForFuzzyMatch(text) {
    return text
        .normalize("NFKC")
        .split("\n")
        .map((line) => line.trimEnd())
        .join("\n")
        .replace(/[\u2018\u2019\u201A\u201B]/g, "'")
        .replace(/[\u201C\u201D\u201E\u201F]/g, '"')
        .replace(/[\u2010\u2011\u2012\u2013\u2014\u2015\u2212]/g, "-")
        .replace(/[\u00A0\u2002-\u200A\u202F\u205F\u3000]/g, " ")
}

/**
 * Line ending of the line containing `offset`: its own LF or CRLF, or that of the line
 * before for an unterminated last line. A lone CR only counts in files without any LF
 * (classic Mac line endings); elsewhere it is more likely a control character.
 */
function lineEndingAt(content, offset) {
    let lineFeed = content.indexOf("\n", offset)
    if (lineFeed === -1) lineFeed = content.lastIndexOf("\n", offset)
    if (lineFeed === -1) return content.includes("\r") ? "\r" : "\n"
    return content[lineFeed - 1] === "\r" ? "\r\n" : "\n"
}

/**
 * Apply replacements matched in `normalizeToLF(original)` to `original` itself, so
 * text outside the replaced ranges keeps its bytes, line endings included. Line
 * breaks in the new text take the ending of the line the replacement starts on.
 */
export function applyReplacementsToOriginal(original, replacements) {
    // Only CRLF changes length when normalizing, so adding the number of CRLFs before
    // a normalized offset gives the original offset.
    let crlfBefore = 0
    let nextCrlf = original.indexOf("\r\n")
    const toOriginal = (offset) => {
        while (nextCrlf !== -1 && nextCrlf - crlfBefore < offset) {
            crlfBefore++
            nextCrlf = original.indexOf("\r\n", nextCrlf + 2)
        }
        return offset + crlfBefore
    }

    const parts = []
    let endsWithCr = false
    const push = (part) => {
        if (part.length === 0) return
        // A CR before a seam and an LF after it would merge into one CRLF; an extra LF
        // keeps the line breaks the edit intended.
        if (endsWithCr && part[0] === "\n") parts.push("\n")
        parts.push(part)
        endsWithCr = part[part.length - 1] === "\r"
    }
    let position = 0
    for (const replacement of replacements) {
        const start = toOriginal(replacement.matchIndex)
        push(original.slice(position, start))
        const ending = lineEndingAt(original, start)
        push(ending === "\n" ? replacement.newText : replacement.newText.replaceAll("\n", ending))
        position = toOriginal(replacement.matchIndex + replacement.matchLength)
    }
    push(original.slice(position))
    return parts.join("")
}

function lineSpans(content) {
    let offset = 0
    return (content.match(/[^\n]*\n|[^\n]+/g) ?? []).map((line) => {
        const span = { start: offset, end: offset + line.length }
        offset = span.end
        return span
    })
}

function replacementLineRange(lines, replacement) {
    const start = replacement.matchIndex
    const end = replacement.matchIndex + replacement.matchLength
    const startLine = lines.findIndex((line) => start >= line.start && start < line.end)
    if (startLine === -1) throw new Error("Replacement range is outside the base content.")
    let endLine = startLine
    while (endLine < lines.length && lines[endLine].end < end) endLine++
    if (endLine >= lines.length) throw new Error("Replacement range is outside the base content.")
    return { startLine, endLine: endLine + 1 }
}

function applyReplacements(content, replacements, offset = 0) {
    let result = content
    for (let i = replacements.length - 1; i >= 0; i--) {
        const { matchIndex, matchLength, newText } = replacements[i]
        const at = matchIndex - offset
        result = result.slice(0, at) + newText + result.slice(at + matchLength)
    }
    return result
}

/**
 * Turn replacements matched against the fuzzy-normalized text into replacements of
 * the real text: each is widened to the whole lines it touches, those lines are
 * rewritten from the normalized form, and every other line keeps its original bytes.
 */
function widenReplacementsToLines(original, base, replacements) {
    const originalLines = lineSpans(original)
    const baseLines = lineSpans(base)
    if (originalLines.length !== baseLines.length) {
        throw new Error("Cannot preserve unchanged lines because the base content has a different line count.")
    }
    const groups = []
    for (const replacement of [...replacements].sort((a, b) => a.matchIndex - b.matchIndex)) {
        const range = replacementLineRange(baseLines, replacement)
        const current = groups[groups.length - 1]
        if (current && range.startLine < current.endLine) {
            current.endLine = Math.max(current.endLine, range.endLine)
            current.replacements.push(replacement)
            continue
        }
        groups.push({ ...range, replacements: [replacement] })
    }
    return groups.map((group) => {
        const groupStart = baseLines[group.startLine].start
        const groupEnd = baseLines[group.endLine - 1].end
        const originalStart = originalLines[group.startLine].start
        return {
            matchIndex: originalStart,
            matchLength: originalLines[group.endLine - 1].end - originalStart,
            newText: applyReplacements(base.slice(groupStart, groupEnd), group.replacements, groupStart)
        }
    })
}

function fuzzyFind(content, oldText) {
    const exact = content.indexOf(oldText)
    if (exact !== -1) return { found: true, index: exact, matchLength: oldText.length, fuzzy: false }
    const fuzzyContent = normalizeForFuzzyMatch(content)
    const fuzzyOld = normalizeForFuzzyMatch(oldText)
    const index = fuzzyContent.indexOf(fuzzyOld)
    if (index === -1) return { found: false, index: -1, matchLength: 0, fuzzy: false }
    return { found: true, index, matchLength: fuzzyOld.length, fuzzy: true }
}

function countOccurrences(content, oldText) {
    return normalizeForFuzzyMatch(content).split(normalizeForFuzzyMatch(oldText)).length - 1
}

function which(i, total, single, many) {
    return total === 1 ? single : many.replace("{i}", String(i))
}

/**
 * Apply edits to LF-normalized content. Returns `{ baseContent, newContent,
 * replacements }`, the replacements sorted and expressed against baseContent. Every
 * failure throws with a message written for the model.
 */
export function applyEdits(normalizedContent, edits, path) {
    const normalizedEdits = edits.map((edit) => ({
        oldText: normalizeToLF(edit.oldText),
        newText: normalizeToLF(edit.newText)
    }))
    const total = normalizedEdits.length

    normalizedEdits.forEach((edit, i) => {
        if (edit.oldText.length === 0) {
            throw new Error(
                which(i, total, `oldText must not be empty in ${path}.`, `edits[{i}].oldText must not be empty in ${path}.`)
            )
        }
    })

    const usedFuzzy = normalizedEdits.some((edit) => fuzzyFind(normalizedContent, edit.oldText).fuzzy)
    const base = usedFuzzy ? normalizeForFuzzyMatch(normalizedContent) : normalizedContent

    const matched = normalizedEdits.map((edit, i) => {
        const match = fuzzyFind(base, edit.oldText)
        if (!match.found) {
            throw new Error(
                which(
                    i,
                    total,
                    `Could not find the exact text in ${path}. The old text must match exactly including all whitespace and newlines.`,
                    `Could not find edits[{i}] in ${path}. The oldText must match exactly including all whitespace and newlines.`
                )
            )
        }
        const occurrences = countOccurrences(base, edit.oldText)
        if (occurrences > 1) {
            throw new Error(
                which(
                    i,
                    total,
                    `Found ${occurrences} occurrences of the text in ${path}. The text must be unique. Please provide more context to make it unique.`,
                    `Found ${occurrences} occurrences of edits[{i}] in ${path}. Each oldText must be unique. Please provide more context to make it unique.`
                )
            )
        }
        return { editIndex: i, matchIndex: match.index, matchLength: match.matchLength, newText: edit.newText }
    })

    matched.sort((a, b) => a.matchIndex - b.matchIndex)
    for (let i = 1; i < matched.length; i++) {
        const previous = matched[i - 1]
        const current = matched[i]
        if (previous.matchIndex + previous.matchLength > current.matchIndex) {
            throw new Error(
                `edits[${previous.editIndex}] and edits[${current.editIndex}] overlap in ${path}. Merge them into one edit or target disjoint regions.`
            )
        }
    }

    const replacements = usedFuzzy ? widenReplacementsToLines(normalizedContent, base, matched) : matched
    const newContent = applyReplacements(normalizedContent, replacements)
    if (newContent === normalizedContent) {
        throw new Error(
            total === 1
                ? `No changes made to ${path}. The replacement produced identical content. This might indicate an issue with special characters or the text not existing as expected.`
                : `No changes made to ${path}. The replacements produced identical content.`
        )
    }
    return { baseContent: normalizedContent, newContent, replacements }
}

/**
 * A short diff for the person watching, built from the replacements themselves
 * rather than a general diff algorithm: each one is the lines it removed and the
 * lines it put back, under the line number where it starts in the old file.
 */
export function describeReplacements(baseContent, replacements, maxLines = 40) {
    const out = []
    for (const replacement of replacements) {
        const line = baseContent.slice(0, replacement.matchIndex).split("\n").length
        const removed = baseContent.slice(replacement.matchIndex, replacement.matchIndex + replacement.matchLength)
        out.push({ kind: "hunk", text: `@@ line ${line}` })
        for (const text of trimFinalNewline(removed).split("\n")) out.push({ kind: "removed", text })
        for (const text of trimFinalNewline(replacement.newText).split("\n")) out.push({ kind: "added", text })
    }
    if (out.length > maxLines) {
        const hidden = out.length - maxLines
        return [...out.slice(0, maxLines), { kind: "hunk", text: `… ${hidden} more diff lines` }]
    }
    return out
}

function trimFinalNewline(text) {
    return text.endsWith("\n") ? text.slice(0, -1) : text
}
