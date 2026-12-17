"""Offline trainer only. Python 3.9+, PyTorch 2.3 CPU. No downloaded weights."""
import base64
import collections
import json
import re
import unicodedata
from pathlib import Path

import torch
from torch.nn import functional as F

root = Path(__file__).resolve().parent.parent
examples = json.loads((root / "scripts/command-samples.json").read_text(encoding="utf-8"))
torch.manual_seed(1729)
torch.set_num_threads(1)
dim = 32


def features(text):
    # Keep in sync with command-encoder.mjs. Han characters and English words
    # share the same vector space. Bigrams encode short local dependencies.
    tokens = re.findall(r"[a-z]+|[0-9]+|[\u3400-\u9fff]", unicodedata.normalize("NFKC", text).lower())
    tokens = ["#" if x.isdigit() else x for x in tokens]
    return set(tokens + [a + ":" + b for a, b in zip(tokens, tokens[1:])])


rows = [(idx, features(text)) for idx, texts in enumerate(examples.values()) for text in texts]
counts = collections.Counter(f for _, fs in rows for f in fs)
# Prioritize individual tokens (including rare typos) over infrequent pairs.
singles = [f for f in counts if ":" not in f]
pairs = sorted((f for f in counts if ":" in f), key=lambda f: (-counts[f], f))
vocab = sorted(singles + pairs[:max(0, 1240 - len(singles))])
x = torch.tensor([[float(f in fs) for f in vocab] for _, fs in rows])
y = torch.tensor([idx for idx, _ in rows])
# Train pooled subword embeddings against learned unit-length class anchors.
# Independent feature dropout prevents memorizing entire sample phrases.
table = torch.nn.Parameter(torch.randn(len(vocab), dim) * 0.03)
anchors = torch.nn.Parameter(torch.randn(len(examples), dim))
optimizer = torch.optim.AdamW([table, anchors], lr=0.025)
for step in range(160):
    optimizer.zero_grad()
    z = F.normalize(F.dropout(x, p=0.18) @ table)
    centers = F.normalize(anchors)
    scores = z @ centers.T
    loss = F.cross_entropy(scores * 12, y) + 0.5 * (1 - scores[torch.arange(len(y)), y]).mean()
    loss.backward()
    optimizer.step()

# Keep the original vocabulary and geometry as a reference. Learn dictation
# examples and new labels without displacing useful pairs for older commands.
voice = json.loads((root / "scripts/command-voice.json").read_text(encoding="utf-8"))
intents = list(dict.fromkeys([*examples, *voice]))
extra = [(intents.index(name), features(text)) for name, texts in voice.items() for text in texts]
additional = collections.Counter(f for _, fs in extra for f in fs if f not in counts)
new_terms = sorted(additional, key=lambda f: (":" in f, -additional[f], f))
vocab.extend([f for f in new_terms if additional[f] >= 2][:32])
with torch.no_grad():
    reference = F.normalize(x @ table)
    old_vectors = table.detach().clone()
    table = torch.nn.Parameter(torch.cat([table, torch.zeros(len(vocab)-table.size(0), dim)]))
    anchors = torch.nn.Parameter(torch.cat([anchors, torch.randn(len(intents)-len(examples), dim)]))
rows.extend(extra)
x = torch.tensor([[float(f in fs) for f in vocab] for _, fs in rows])
y = torch.tensor([idx for idx, _ in rows])
optimizer = torch.optim.AdamW([table, anchors], lr=0.009)
for step in range(85):
    optimizer.zero_grad()
    scores = F.normalize(F.dropout(x, p=0.16) @ table) @ F.normalize(anchors).T
    losses = F.cross_entropy(scores * 12, y, reduction="none") + 0.5 * (1 - scores[torch.arange(len(y)), y])
    stable = F.normalize(x[:len(reference)] @ table)
    drift = (1 - (stable * reference).sum(dim=1)).mean()
    penalty = (table[:len(old_vectors)] - old_vectors).square().mean()
    loss = losses.mean() + losses[len(reference):].mean() + 30 * drift + 30 * penalty
    loss.backward()
    optimizer.step()

# Precompute normalized intent prototypes from their example embeddings.
with torch.no_grad():
    z = F.normalize(x @ table)
    prototypes = F.normalize(torch.stack([z[y == idx].mean(0) for idx in range(len(intents))]))
    matrix = torch.cat([table / table.abs().max(), prototypes])
    packed = (matrix * 127).round().to(torch.int8).numpy().tobytes()
    output = dict(version=1, dim=dim, vocab=vocab, intents=intents,
                  weights=base64.b64encode(packed).decode("ascii"))
    target = root / "src/command-embeddings.json"
    encoded = (json.dumps(output, ensure_ascii=False, separators=(",", ":")) + "\n").encode()
    if len(encoded) >= 64 * 1024:
        raise ValueError(f"Model size {len(encoded)} exceeds 64 KiB budget")
    target.write_bytes(encoded)
    print(f"{len(rows)} samples, {len(vocab)} features, {len(intents)} intents, {target.stat().st_size} bytes")
