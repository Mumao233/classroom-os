"""PR-12b reference scoring. Token IDs never leave the private evidence store."""
from collections import Counter
from hashlib import sha256
import hmac
import re
from unicodedata import normalize

PROFILE = "nfkc-casefold-han-digit-v1"
CATEGORIES = {"en_finance": 5, "en_stem": 5, "zh_course": 5, "mixed": 10, "acoustic": 5}
LANGUAGES = {"en": "WER", "zh": "CER", "mixed": "MER"}
SAMPLE_RATE = 16_000
MAX_TOKENS = 2048


def require(value):
    if not value:
        raise ValueError("invalid PR-12b evidence")


def fields(row, labels):
    require(type(row) is dict and set(row) == set(labels.split()))


def integer(value, low=0, high=2**63-1):
    require(type(value) is int and low <= value <= high)
    return value


def fingerprint(value):
    require(isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value))
    return value


def sequence(values):
    require(type(values) is list and len(values) <= MAX_TOKENS)
    for value in values:
        fingerprint(value)


def tokens(text, lang):
    """Use only inside an approved private scorer. Keep signs, decimals, fractions and percentages."""
    require(lang in LANGUAGES and isinstance(text, str) and len(text) <= 100_000)
    raw = normalize("NFKC", text).casefold().translate(str.maketrans("−⁄∕’", "-//'"))
    out = []
    word = []

    def flush():
        if word:
            out.append("".join(word))
            word.clear()

    for i, c in enumerate(raw):
        before = raw[i - 1] if i else ""
        after = raw[i + 1:i + 2]
        if c.isalpha() and lang != "zh" and "a" <= c <= "z":
            word.append(c)
        elif c == "'" and word and "a" <= after <= "z":
            word.append(c)
        else:
            flush()
            if (c.isalnum() or (c in "+-" and after.isdecimal())
                    or (c in "./,:" and before.isdecimal() and after.isdecimal())
                    or (c == "%" and before.isdecimal())):
                # A whole number is a single English/mixed token. Punctuation separates numeric groups.
                if c.isdecimal() and lang != "zh" and before.isdecimal():
                    out[-1] += c
                else:
                    out.append(c)
    flush()
    require(len(out) <= MAX_TOKENS)
    return out


def mask(text, lang, private_clip_key):
    """One fresh secret per clip. Use it for that clip's reference and every prediction, in memory only."""
    require(type(private_clip_key) is bytes and len(private_clip_key) >= 32)
    return [hmac.new(private_clip_key, t.encode(), sha256).hexdigest() for t in tokens(text, lang)]


def validate_clip(clip):
    fields(clip, "id group lang samples pcm source human_reference reference terms speech_start sentence_ends")
    require(re.fullmatch(r"C(?:0[1-9]|[12][0-9]|30)", clip["id"]))
    for k in ("pcm", "source", "human_reference"):
        fingerprint(clip[k])
    n = integer(clip["samples"], 60 * SAMPLE_RATE, 180 * SAMPLE_RATE)
    group = clip["group"]
    require(group in CATEGORIES and clip["lang"] in LANGUAGES)
    if group != "acoustic":
        require(clip["lang"] == group.split("_")[0])
    reference = clip["reference"]
    sequence(reference)
    require(reference and type(clip["terms"]) is list)
    previous = 0
    for pair in clip["terms"]:
        require(type(pair) is list and len(pair) == 2)
        start = integer(pair[0], previous, len(reference) - 1)
        previous = integer(pair[1], start + 1, len(reference))
    previous = integer(clip["speech_start"], 0, n - 1)
    require(type(clip["sentence_ends"]) is list and 0 < len(clip["sentence_ends"]) <= len(reference))
    for end in clip["sentence_ends"]:
        previous = integer(end, previous + 1, n)


def align(reference, prediction, terms):
    """Unit-cost Levenshtein. Tie order diagonal, deletion, insertion. No cross-clip alignment."""
    require(0 < len(reference) <= MAX_TOKENS and len(prediction) <= MAX_TOKENS)
    costs = list(range(len(prediction) + 1))
    directions = []
    for i, truth in enumerate(reference, 1):
        row = [i]
        path = bytearray(len(prediction) + 1)
        path[0] = 1
        for j, observed in enumerate(prediction, 1):
            options = (costs[j - 1] + (truth != observed), costs[j] + 1, row[-1] + 1)
            best = min(options)
            path[j] = options.index(best)
            row.append(best)
        costs = row
        directions.append(path)
    i, j = len(reference), len(prediction)
    exact = {}
    counts = Counter(reference=i, errors=costs[-1], terms=len(terms), correct_terms=0,
                     substitutions=0, insertions=0, deletions=0)
    while i or j:
        direction = directions[i - 1][j] if i else 2
        if direction == 0:
            i, j = i - 1, j - 1
            if reference[i] == prediction[j]:
                exact[i] = j
            else:
                counts["substitutions"] += 1
        elif direction == 1:
            i -= 1
            counts["deletions"] += 1
        else:
            j -= 1
            counts["insertions"] += 1
    for start, end in terms:
        if start in exact and all(exact.get(i) == exact[start] + i - start for i in range(start, end)):
            counts["correct_terms"] += 1
    return counts


def nearest(values):
    values = sorted(values)
    return {f"p{p}_ms": values[(len(values) * p + 99) // 100 - 1] if values else None for p in (50, 95)}


def latency(clip, first, stable):
    """Clock origin is acquisition of PCM sample zero. Each reference endpoint maps to one final display."""
    require(type(stable) is list and len(stable) == len(clip["sentence_ends"]))

    def delay(ms, sample):
        delta = 16 * integer(ms) - sample
        require(delta >= 0)
        return delta / 16

    initial = delay(first, clip["speech_start"])
    finals = [delay(ms, end) for ms, end in zip(stable, clip["sentence_ends"], strict=True)]
    require(all(ms >= first for ms in stable))
    return initial, finals


def summarize(counts, first, finals):
    result = {}
    for lang, name in LANGUAGES.items():
        c = counts[lang]
        result[name] = dict(c, reference=c["reference"], errors=c["errors"],
                            error_rate=c["errors"] / c["reference"] if c["reference"] else None)
    terms = sum(c["terms"] for c in counts.values())
    hits = sum(c["correct_terms"] for c in counts.values())
    return dict(languages=result, terms=terms, hits=hits, term_accuracy=hits / terms if terms else None,
                first=dict(n=len(first), **nearest(first)), stable=dict(n=len(finals), **nearest(finals)))
