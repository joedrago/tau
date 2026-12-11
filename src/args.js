/*
 * Checking a tool call's arguments before the tool sees them.
 *
 * A tool call arrives as a string the model wrote, and local models get it wrong in
 * a handful of familiar ways: JSON that does not parse, a number sent as "5", a
 * boolean as "true". Each of these becomes either a quiet repair (for the harmless
 * ones) or an error result that says exactly what was wrong, which a model can act
 * on — never a crash, and never a tool running on arguments it did not expect.
 *
 * The schemas are plain JSON Schema literals, and this understands only the part of
 * JSON Schema the tools use: object, string, number, integer, boolean, array, and
 * `required`.
 */

export class ArgumentError extends Error {}

/** Parse the raw argument text. An empty string is an empty object. */
export function parseArguments(raw) {
    if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return {}
    if (typeof raw === "object") return raw
    let value
    try {
        value = JSON.parse(raw)
    } catch (error) {
        throw new ArgumentError(`the arguments are not valid JSON (${error.message}). Send a single JSON object.`)
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) {
        throw new ArgumentError("the arguments must be a JSON object.")
    }
    return value
}

function typeOf(value) {
    if (Array.isArray(value)) return "array"
    if (value === null) return "null"
    return typeof value
}

/** Check (and gently repair) one value against its schema. */
function checkValue(schema, value, where) {
    switch (schema.type) {
        case "string":
            if (typeof value === "string") return value
            if (typeof value === "number" || typeof value === "boolean") return String(value)
            break
        case "number":
        case "integer": {
            const number = typeof value === "string" && value.trim() !== "" ? Number(value) : value
            if (typeof number === "number" && Number.isFinite(number)) {
                return schema.type === "integer" ? Math.trunc(number) : number
            }
            break
        }
        case "boolean":
            if (typeof value === "boolean") return value
            if (value === "true") return true
            if (value === "false") return false
            break
        case "array":
            if (Array.isArray(value)) {
                return schema.items ? value.map((item, i) => checkValue(schema.items, item, `${where}[${i}]`)) : value
            }
            break
        case "object":
            if (typeOf(value) === "object") return checkObject(schema, value, where)
            break
        default:
            return value
    }
    throw new ArgumentError(
        `${where} should be ${article(schema.type)} ${schema.type}, not ${article(typeOf(value))} ${typeOf(value)}.`
    )
}

function article(word) {
    return /^[aeiou]/.test(word) ? "an" : "a"
}

function checkObject(schema, value, where) {
    const out = { ...value }
    for (const name of schema.required ?? []) {
        if (out[name] === undefined || out[name] === null) {
            throw new ArgumentError(`${where ? `${where}.` : ""}${name} is required.`)
        }
    }
    for (const [name, propertySchema] of Object.entries(schema.properties ?? {})) {
        if (out[name] === undefined || out[name] === null) {
            delete out[name]
            continue
        }
        out[name] = checkValue(propertySchema, out[name], where ? `${where}.${name}` : name)
    }
    return out
}

/**
 * Parse and check a tool call's arguments. `tool.prepare`, when a tool has one, runs
 * first, to reshape the forms a model is known to send instead of the right one.
 */
export function checkArguments(tool, raw) {
    let args = parseArguments(raw)
    if (tool.prepare) args = tool.prepare(args)
    return checkObject(tool.parameters, args, "")
}
