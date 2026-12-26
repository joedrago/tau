/*
 * Telling Shift-Enter and Ctrl-Enter from Enter.
 *
 * By default a terminal sends the same byte for all of them, so it has to be asked to
 * report modifiers. Once asked, it reports other keys differently too. The decoder here
 * turns all of that back into what a terminal ordinarily sends, so the rest of tau never
 * sees the difference, except that:
 *
 *   \r   is Enter
 *   \n   is Enter with Shift, Ctrl or Alt: a new line in the message
 *
 * On Windows the request is win32-input-mode, where the console sends every key event,
 * releases included. Elsewhere it is the kitty keyboard protocol and, for xterm and
 * tmux, modifyOtherKeys. A terminal ignores the ones it does not know.
 */

const WINDOWS = process.platform === "win32"
export const KEYS_ON = WINDOWS ? "\x1b[?9001h" : "\x1b[>4;2m\x1b[>1u"
export const KEYS_OFF = WINDOWS ? "\x1b[?9001l" : "\x1b[<u\x1b[>4m"

const SHIFT = 1
const ALT = 2
const CTRL = 4

const REPORT = new RegExp(
    [
        String.raw`\x1b\[(?<win>[\d;]*)_`,
        String.raw`\x1b\[27;(?<otherMods>\d+);(?<otherCode>\d+)~`,
        String.raw`\x1b\[(?<code>\d+)(?::\d*)*(?:;(?<mods>\d*)[\d:;]*)?u`,
        // Arrows and the like, which kitty's protocol marks with Caps and Num Lock.
        String.raw`\x1b\[(?<number>\d+);(?<keyMods>\d+)(?<final>[A-HPQS~])`,
        String.raw`(?<altEnter>\x1b\r)`
    ].join("|"),
    "g"
)

// Windows virtual key codes, and kitty's codes for the keypad, as the end of a CSI.
const WIN_KEYS = {
    33: "5~",
    34: "6~",
    35: "F",
    36: "H",
    37: "D",
    38: "A",
    39: "C",
    40: "B",
    45: "2~",
    46: "3~",
    112: "P",
    113: "Q",
    114: "R",
    115: "S",
    116: "15~",
    117: "17~",
    118: "18~",
    119: "19~",
    120: "20~",
    121: "21~",
    122: "23~",
    123: "24~"
}
const KEYPAD = {
    57417: "D",
    57418: "C",
    57419: "A",
    57420: "B",
    57421: "5~",
    57422: "6~",
    57423: "H",
    57424: "F",
    57425: "2~",
    57426: "3~"
}

/** A key that types nothing, as xterm sends it. */
function special(key, mods) {
    const number = key.slice(0, -1)
    const final = key.slice(-1)
    if (mods === 0) return /[PQRS]/.test(final) ? `\x1bO${final}` : `\x1b[${number}${final}`
    return `\x1b[${number || 1};${mods + 1}${final}`
}

/** A key by its Unicode code point, as a terminal sends it when not asked for more. */
function typed(code, mods) {
    if (code === 13 || code === 57414) return mods === 0 ? "\r" : "\n"
    if (KEYPAD[code]) return special(KEYPAD[code], mods)
    // Private use: keys such as Caps Lock and volume, which type nothing.
    if ((code >= 57344 && code <= 63743) || code > 0x10ffff) return ""
    if (code === 9 && mods & SHIFT) return "\x1b[Z"
    let text = String.fromCodePoint(code)
    if (mods & SHIFT) text = text.toUpperCase()
    if (mods & CTRL) {
        const upper = text.toUpperCase()
        if (code === 127) text = "\b"
        else if (code === 32) text = "\0"
        else if (code === 47) text = "\x1f"
        else if (upper >= "@" && upper <= "_") text = String.fromCharCode(upper.charCodeAt(0) & 31)
    }
    return (mods & ALT ? "\x1b" : "") + text
}

/** One Windows key event: virtual key; scan code; UTF-16 unit; down; state; repeats. */
function windowsKey(fields) {
    const [vk = 0, , unit = 0, down = 0, state = 0, repeats = 1] = fields.split(";").map(Number)
    // Releasing Alt is what types a character entered by its number on the keypad.
    if (!down) return vk === 18 && unit ? String.fromCharCode(unit) : ""
    let mods = (state & 0x10 ? SHIFT : 0) | (state & 0x03 ? ALT : 0) | (state & 0x0c ? CTRL : 0)
    let text = ""
    if (vk === 13) text = typed(13, mods)
    else if (vk === 8) text = typed(127, mods)
    else if (vk === 9) text = typed(9, mods)
    else if (WIN_KEYS[vk]) text = special(WIN_KEYS[vk], mods)
    else if (unit) {
        // Ctrl and Alt together are AltGr, which has already done its work.
        if (mods & CTRL) mods &= ~ALT
        text = (mods & ALT ? "\x1b" : "") + String.fromCharCode(unit)
    } else if (mods & CTRL && ((vk >= 65 && vk <= 90) || vk === 32)) text = typed(vk, mods & ~SHIFT)
    return text.repeat(Math.max(1, repeats))
}

/** The modifiers in a report: one more than the bits, of which the locks do not count. */
function modifiers(field) {
    return (Number(field || 1) - 1) & (SHIFT | ALT | CTRL)
}

export class KeyDecoder {
    constructor() {
        this.partial = ""
        this.surrogate = ""
        this.windows = false
    }

    /** Decode more input. A report cut short by the end of a read waits for the rest. */
    write(data) {
        let text = this.partial + data
        // A lone Esc is a key of its own, unless keys are coming as Windows events.
        // eslint-disable-next-line no-control-regex
        const cut = (this.windows ? /\x1b(?:\[[\d;]*)?$/ : /\x1b\[\d[\d;:]*$/).exec(text)
        this.partial = cut ? cut[0] : ""
        if (cut) text = text.slice(0, cut.index)

        let out =
            this.surrogate +
            text.replace(REPORT, (all, ...rest) => {
                const g = rest.at(-1)
                if (g.win !== undefined) {
                    this.windows = true
                    return windowsKey(g.win)
                }
                if (g.otherCode) return typed(Number(g.otherCode), modifiers(g.otherMods))
                if (g.code) return typed(Number(g.code), modifiers(g.mods))
                if (g.final) return special((g.final === "~" ? g.number : "") + g.final, modifiers(g.keyMods))
                return "\n"
            })
        // Windows sends an emoji as two events, and half of one cannot be passed on.
        this.surrogate = /[\ud800-\udbff]$/.test(out) ? out.slice(-1) : ""
        if (this.surrogate) out = out.slice(0, -1)
        return out
    }
}
