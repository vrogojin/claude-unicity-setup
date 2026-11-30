#!/usr/bin/env python3
"""Independent implementation of the a2a-thread/1 commit + mid (design docs/a2a-threads-design.md section 3.2).

  gen-a2a-thread-vectors.py                   -> (re)generate test/fixtures/a2a-thread-vectors.json
  gen-a2a-thread-vectors.py --recompute FILE  -> read vectors FILE, print JSON [{commit, mid}, ...] recomputed
                                                 from each vector's `fields` (used by the JS test as a cross-check)
Pure stdlib; deterministic (seeded). Does not import anything from the JS implementation.
"""
import hashlib
import json
import os
import random
import sys


def commit_of(f):
    genesis = f.get("tid") in (None, "genesis")
    topic = (f.get("topic") or "").encode("utf-8").hex()
    line = [
        "a2a-thread/1",
        "author:" + f["author"],
        "kind:" + f["kind"],
        "tid:" + ("genesis" if genesis else f["tid"]),
        "topic:" + topic,
        "participants:" + ",".join(sorted(f.get("participants") or [])),
        "to:" + ",".join(sorted(f.get("to") or [])),
        "parents:" + ",".join(sorted(f.get("parents") or [])),
        "re:" + (f.get("re") or ""),
        "ts:" + str(int(f["ts"])),
        "skill:" + (f.get("skill") or ""),
        "receipts:" + ("1" if f.get("receipts", True) else "0"),
        "text:" + hashlib.sha256((f.get("text") or "").encode("utf-8")).hexdigest(),
    ]
    return "\n".join(line) + "\n"


def mid_of(f):
    return hashlib.sha256(commit_of(f).encode("ascii")).hexdigest()


def generate():
    rng = random.Random(20260101)
    hx = lambda: "%064x" % rng.getrandbits(256)
    topics = ["", "plain topic", "Zażółć gęślą jaźń ☃", "emoji \U0001F680\U0001F9EA thread", "日本語のトピック", "a" * 120,
              "line with spaces  and  tabs-free", "é́ combining"]
    texts = ["", "hello", "multi\nline\ttext", "unicode ü中文 \U0001F600", "quote \" backslash \\ slash /", "x" * 4000,
             "  separator", "trailing newline\n"]
    skills = ["", "", "echo", "code-review", "A.b_c-9", "s" * 64]
    kinds = ["a2a.message", "a2a.reply", "a2a.thread.merge"]
    vectors = []
    for i in range(48):
        author = hx()
        genesis = i % 3 == 0
        f = {"author": author, "ts": rng.choice([0, 1, 1764500000123, 4102444800000, rng.randrange(0, 4102444800000)]),
             "skill": rng.choice(skills), "receipts": rng.choice([True, False]), "text": rng.choice(texts), "re": ""}
        if genesis:
            others = [hx() for _ in range(rng.randrange(1, 8))]
            parts = others + [author]
            rng.shuffle(parts)
            to = rng.sample(others, rng.randrange(0, len(others) + 1))
            rng.shuffle(to)
            f.update(kind="a2a.message", tid=None, topic=rng.choice(topics), participants=parts, to=to, parents=[])
        else:
            parents = [hx() for _ in range(rng.choice([1, 1, 2, 3, 16]))]
            others = [hx() for _ in range(rng.randrange(0, 4))]
            kind = rng.choice(kinds)
            f.update(kind=kind, tid=hx(), topic="", participants=[], to=others, parents=parents)
            if rng.random() < 0.5:
                f["re"] = rng.choice(parents)
            if kind == "a2a.thread.merge":
                f.update(text="", to=[], skill="", re="")
        vectors.append({"fields": f, "commit": commit_of(f), "mid": mid_of(f)})
    # hand-picked edge cases
    a, b, c = "a" * 64, "b" * 64, "c" * 64
    edge = [
        {"author": a, "kind": "a2a.message", "tid": "genesis", "topic": "hi", "participants": [b, a], "to": [b], "parents": [],
         "re": "", "ts": 1764500000123, "skill": "", "receipts": True, "text": "hello"},
        {"author": a, "kind": "a2a.message", "tid": None, "topic": "", "participants": [a, b, c], "to": [c, b], "parents": [],
         "re": "", "ts": 0, "skill": "", "receipts": False, "text": ""},
        {"author": b, "kind": "a2a.reply", "tid": c, "topic": "", "participants": [], "to": [a], "parents": [c, a, b],
         "re": a, "ts": 4102444800000, "skill": "echo", "receipts": True, "text": "r"},
    ]
    for f in edge:
        vectors.append({"fields": f, "commit": commit_of(f), "mid": mid_of(f)})
    return vectors


def main(argv):
    if len(argv) >= 3 and argv[1] == "--recompute":
        with open(argv[2], "r", encoding="utf-8") as fh:
            vs = json.load(fh)
        out = [{"commit": commit_of(v["fields"]), "mid": mid_of(v["fields"])} for v in vs]
        json.dump(out, sys.stdout)
        return 0
    path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "a2a-thread-vectors.json")
    with open(path, "w", encoding="utf-8") as fh:
        json.dump(generate(), fh, indent=1)
        fh.write("\n")
    print("wrote", path)
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv))
