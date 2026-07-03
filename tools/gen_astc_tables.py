"""Extract the data tables an ASTC decoder needs from the ARM astc-encoder sources
and emit them as js/astc-tables.js.

Usage: python gen_astc_tables.py <astcenc-source-dir> <out.js>

<astcenc-source-dir> needs these files from
https://github.com/ARM-software/astc-encoder (Source/, Apache-2.0):
  astcenc_integer_sequence.cpp  astcenc_quantization.cpp
  astcenc_weight_quant_xfer_tables.cpp
"""
import re, os, sys

SRC = sys.argv[1]
OUT = sys.argv[2]

def read(name):
    with open(os.path.join(SRC, name), "r", encoding="utf-8") as f:
        return f.read()

def brace_block(text, start):
    """Return the content of the brace block starting at text[start] == '{'."""
    depth = 0
    for i in range(start, len(text)):
        if text[i] == "{":
            depth += 1
        elif text[i] == "}":
            depth -= 1
            if depth == 0:
                return text[start + 1:i], i
    raise ValueError("unbalanced braces")

def ints(s):
    return [int(x, 0) for x in re.findall(r"-?(?:0x[0-9a-fA-F]+|\d+)", s)]

iseq = read("astcenc_integer_sequence.cpp")
quant = read("astcenc_quantization.cpp")
wxfer = read("astcenc_weight_quant_xfer_tables.cpp")

# trits_of_integer[256][5] and quints_of_integer[128][3]
def table_after(text, decl):
    m = re.search(re.escape(decl), text)
    body, _ = brace_block(text, text.index("{", m.end()))
    return ints(body)

trits = table_after(iseq, "trits_of_integer[256][5]")
assert len(trits) == 256 * 5, len(trits)
quints = table_after(iseq, "quints_of_integer[128][3]")
assert len(quints) == 128 * 3, len(quints)

# color_scrambled_pquant_to_uquant_qN (17 tables, QUANT_6..QUANT_256)
sizes = [6, 8, 10, 12, 16, 20, 24, 32, 40, 48, 64, 80, 96, 128, 160, 192, 256]
color_tables = []
for n in sizes:
    m = re.search(rf"color_scrambled_pquant_to_uquant_q{n}\[{n}\]", quant)
    body, _ = brace_block(quant, quant.index("{", m.end()))
    vals = ints(body)
    assert len(vals) == n, (n, len(vals))
    color_tables.append(vals)

# quant_mode_table[10][128]
m = re.search(r"quant_mode_table\[10\]\[128\]", quant)
body, _ = brace_block(quant, quant.index("{", m.end()))
qmt = ints(body)
assert len(qmt) == 10 * 128, len(qmt)

# weight unscramble_and_unquant_map: third brace group of each of the 12 entries
m = re.search(r"quant_and_xfer_tables\[12\]", wxfer)
outer, _ = brace_block(wxfer, wxfer.index("{", m.end()))
# strip the `#define _ 0` usage: replace bare _ tokens with 0
outer = re.sub(r"\b_\b", "0", outer)
entries = []
i = 0
while True:
    j = outer.find("{", i)
    if j < 0:
        break
    body, end = brace_block(outer, j)
    entries.append(body)
    i = end + 1
assert len(entries) == 12, len(entries)
weight_unq = []
for e in entries:
    groups = []
    i = 0
    while True:
        j = e.find("{", i)
        if j < 0:
            break
        g, end = brace_block(e, j)
        groups.append(ints(g))
        i = end + 1
    assert len(groups) == 4, len(groups)
    weight_unq.append(groups[2])  # unscramble_and_unquant_map

def js_arr(a):
    return "[" + ",".join(str(v) for v in a) + "]"

with open(OUT, "w", encoding="utf-8", newline="\n") as f:
    f.write("""\
// ASTC decoder data tables — MACHINE-GENERATED from the ARM astc-encoder sources
// (github.com/ARM-software/astc-encoder, Apache-2.0). Do not edit by hand; see the
// repo README for the extraction script provenance.
"use strict";

const ASTC_TABLES = {
""")
    f.write("  // trits_of_integer[256][5], flattened\n")
    f.write("  TRITS: new Uint8Array(%s),\n" % js_arr(trits))
    f.write("  // quints_of_integer[128][3], flattened\n")
    f.write("  QUINTS: new Uint8Array(%s),\n" % js_arr(quints))
    f.write("  // color scrambled-pquant -> uquant, for QUANT_6..QUANT_256\n")
    f.write("  COLOR_UNQUANT: [%s],\n" % ",".join("new Uint8Array(%s)" % js_arr(t) for t in color_tables))
    f.write("  // quant_mode_table[integer_count/2][bits] -> color quant level (or -1)\n")
    f.write("  QUANT_MODE: [%s],\n" % ",".join("new Int8Array(%s)" % js_arr(qmt[i * 128:(i + 1) * 128]) for i in range(10)))
    f.write("  // weight unscramble_and_unquant_map for QUANT_2..QUANT_32\n")
    f.write("  WEIGHT_UNQUANT: [%s],\n" % ",".join("new Uint8Array(%s)" % js_arr(t) for t in weight_unq))
    f.write("""};

if (typeof module !== "undefined" && module.exports) module.exports = ASTC_TABLES;
""")
print("wrote", OUT)
