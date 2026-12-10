#!/usr/bin/env python3
"""Older five games: one take per line (seed 42, Danny's usual pick; Danny fixes lines while testing). Locked voice, Mojialand-Brand.md section 11.
Run: HF_HOME=~/Claude/mojialand-voice/hf ../cb-env/bin/python old_takes.py old_lines.csv ../work-old"""
import csv, os, sys, time, torch, torchaudio as ta
from chatterbox.tts import ChatterboxTTS
REF = os.path.expanduser("~/Claude/mojialand-voice/seeds/am_puck.wav")
SET = {"cheer": (0.85, 0.4, 0.8), "soft": (0.5, 0.5, 0.8), "command": (0.65, 0.5, 0.7), "base": (0.7, 0.4, 0.8)}
rows = list(csv.DictReader(open(sys.argv[1], encoding="utf-8"))); out = sys.argv[2]
todo = [r for r in rows if not os.path.exists(os.path.join(out, "raw", r["file"] + "__s42.wav"))]
print(len(rows), "lines,", len(todo), "to make", flush=True)
if todo:
    m = ChatterboxTTS.from_pretrained(device="mps" if torch.backends.mps.is_available() else "cpu"); t0 = time.time()
    os.makedirs(os.path.join(out, "raw"), exist_ok=True)
    for i, r in enumerate(todo, 1):
        ex, cfg, temp = SET[r["type"]]; text = r["speak"]
        if not text.rstrip().endswith((".", "!", "?")): text += "."
        p = os.path.join(out, "raw", r["file"] + "__s42.wav")
        torch.manual_seed(42)
        w = m.generate(text, audio_prompt_path=REF, exaggeration=ex, cfg_weight=cfg, temperature=temp)
        ta.save(p + ".tmp.wav", w, m.sr); os.replace(p + ".tmp.wav", p)
        if i % 50 == 0 or i == len(todo): print(f"{i}/{len(todo)}, {time.time()-t0:.0f} s", flush=True)
print("ALLDONE", flush=True)
